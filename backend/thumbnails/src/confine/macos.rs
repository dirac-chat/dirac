//! macOS: the worker takes the system's "pure computation" sandbox, which
//! denies it every file, the network, every other process and every system
//! service, and caps its memory, its processor time and the files it may
//! write (none).
//!
//! `sandbox_init` has been marked deprecated since macOS 10.8, with the App
//! Sandbox named in its place, which a process of the app cannot take for
//! itself. It is what the system's own programs and the browsers still use.
//! Should a later macOS drop it or make it do nothing, no thumbnail is made
//! there and nothing else of the app changes: it is looked up while the
//! worker runs rather than linked, and the worker tries what must be denied
//! before it reads anything.

use std::ffi::{CStr, c_char, c_int, c_void};

use crate::{WORKER_CPU_SECONDS, WORKER_MEMORY};

/// `SANDBOX_NAMED`: the profile is one of the system's, given by its name.
const SANDBOX_NAMED: u64 = 1;
/// `kSBXProfilePureComputation`.
const PURE_COMPUTATION: &CStr = c"pure-computation";

/// Sets a limit of this process: `now`, which it could raise again up to
/// `most`.
fn limit(resource: c_int, now: u64, most: u64) -> std::io::Result<()> {
    let limit = libc::rlimit {
        rlim_cur: now,
        rlim_max: most,
    };
    // SAFETY: setrlimit with a valid resource and a pointer to a live
    // rlimit; it concerns this process only.
    match unsafe { libc::setrlimit(resource, &limit) } {
        0 => Ok(()),
        _ => Err(std::io::Error::last_os_error()),
    }
}

/// The address space this process has now, up to a megabyte more. It is the
/// least that the system takes as its limit, and found by trying that: what
/// the system tells of it leaves out what it set aside itself, on an Intel
/// build under Rosetta nearly all of it.
fn mapped() -> Result<u64, String> {
    let (mut below, mut enough) = (0, 1 << 48);
    let mut now = std::mem::MaybeUninit::<libc::rlimit>::zeroed();
    // SAFETY: a live rlimit, zeroed, so valid whatever is written.
    let most = unsafe {
        libc::getrlimit(libc::RLIMIT_AS, now.as_mut_ptr());
        now.assume_init().rlim_max
    };
    limit(libc::RLIMIT_AS, enough, most).map_err(|e| format!("memory: {e}"))?;
    while enough - below > 1024 * 1024 {
        let middle = below + (enough - below) / 2;
        match limit(libc::RLIMIT_AS, middle, most) {
            Ok(()) => enough = middle,
            Err(_) => below = middle,
        }
    }
    Ok(enough)
}

/// What the system's crash reporter would otherwise tell the user as a crash
/// of Dirac: a worker that a picture brings down just ends.
extern "C" fn end_quietly(_signal: c_int) {
    // SAFETY: ends this process at once, as a signal handler may.
    unsafe { libc::_exit(crate::exit::DOWN) };
}

fn settle() {
    // SAFETY: the handler only ends the process.
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = end_quietly as *const () as usize;
        action.sa_flags = libc::SA_ONSTACK;
        for signal in [
            libc::SIGABRT,
            libc::SIGBUS,
            libc::SIGFPE,
            libc::SIGILL,
            libc::SIGSEGV,
            libc::SIGTRAP,
            libc::SIGXCPU,
        ] {
            libc::sigaction(signal, &action, std::ptr::null_mut());
        }
    }
    // What the app may have left open to its children: an open file or
    // connection is usable in the sandbox too.
    // SAFETY: getdtablesize only answers, and closing a descriptor that is
    // not open is harmless.
    unsafe {
        for fd in 3..libc::getdtablesize().clamp(256, 65_536) {
            libc::close(fd);
        }
    }
    // SAFETY: a valid, NUL-terminated path.
    unsafe { libc::chdir(c"/".as_ptr()) };
}

fn cap_memory_and_time() -> Result<(), String> {
    for (what, resource, value) in [
        ("memory", libc::RLIMIT_AS, mapped()? + WORKER_MEMORY),
        ("processor time", libc::RLIMIT_CPU, WORKER_CPU_SECONDS),
        // It writes no file.
        ("file size", libc::RLIMIT_FSIZE, 0),
        ("core size", libc::RLIMIT_CORE, 0),
    ] {
        limit(resource, value, value).map_err(|e| format!("{what}: {e}"))?;
    }
    Ok(())
}

fn sandbox() -> Result<(), String> {
    type Init = unsafe extern "C" fn(*const c_char, u64, *mut *mut c_char) -> c_int;
    // SAFETY: looks a name up among what is loaded.
    let found = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"sandbox_init".as_ptr()) };
    if found.is_null() {
        return Err("this macOS has no sandbox_init".to_owned());
    }
    // SAFETY: `sandbox_init` has had this signature since it exists.
    let init = unsafe { std::mem::transmute::<*mut c_void, Init>(found) };
    let mut error: *mut c_char = std::ptr::null_mut();
    // SAFETY: a NUL-terminated name, and a pointer that takes the message.
    if unsafe { init(PURE_COMPUTATION.as_ptr(), SANDBOX_NAMED, &mut error) } == 0 {
        return Ok(());
    }
    let why = if error.is_null() {
        std::io::Error::last_os_error().to_string()
    } else {
        // SAFETY: a message the call made, NUL-terminated; it ends with the
        // process.
        unsafe { CStr::from_ptr(error) }
            .to_string_lossy()
            .into_owned()
    };
    Err(format!("sandbox_init: {why}"))
}

/// That the sandbox holds, tried rather than believed: what any process may
/// do without it is refused, and refused as not permitted.
fn holds() -> Result<(), String> {
    let refused = |what: &str, tried: std::io::Result<()>| match tried {
        Err(e) if e.raw_os_error() == Some(libc::EPERM) => Ok(()),
        Err(e) => Err(format!("{what} failed, but not for the sandbox: {e}")),
        Ok(()) => Err(format!("{what} is allowed in the sandbox")),
    };
    refused(
        "looking at a file",
        std::fs::symlink_metadata("/usr/lib/dyld").map(drop),
    )?;
    refused(
        "signaling another process",
        // SAFETY: signal 0 only asks whether a signal could be sent.
        match unsafe { libc::kill(libc::getppid(), 0) } {
            0 => Ok(()),
            _ => Err(std::io::Error::last_os_error()),
        },
    )
}

pub(super) fn confine() -> Result<(), String> {
    settle();
    sandbox()?;
    holds()?;
    cap_memory_and_time()
}

/// - `service`: asks the system for the service `value` names, as a way to
///   the clipboard or the user's keychain.
pub(super) fn probe(name: &str, value: &std::ffi::OsStr) -> Option<i32> {
    if name != "service" {
        return None;
    }
    unsafe extern "C" {
        static bootstrap_port: u32;
        fn bootstrap_look_up(port: u32, name: *const c_char, found: *mut u32) -> c_int;
    }
    let service = std::ffi::CString::new(value.as_encoded_bytes()).ok()?;
    let mut port = 0;
    // SAFETY: a NUL-terminated name and a live place for the port.
    let answer = unsafe { bootstrap_look_up(bootstrap_port, service.as_ptr(), &mut port) };
    println!("service {value:?}: {answer}");
    Some(i32::from(answer == 0))
}
