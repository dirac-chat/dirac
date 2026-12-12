//! Linux: the worker closes every descriptor but its standard streams, moves
//! to `/`, caps its address space and processor time, makes sure that it runs
//! on one thread (the filter holds only that one), gives up gaining
//! privileges, has Landlock deny it every file and the network where the
//! kernel has Landlock, and installs a seccomp filter that kills it on any
//! system call but reading its input, writing its output and managing its
//! memory. Landlock is a second wall behind the filter, which already allows
//! no call that opens a file or a socket.

use crate::{WORKER_CPU_SECONDS, WORKER_MEMORY};

/// The address space this process has now: 0 where it cannot be told.
fn mapped() -> u64 {
    let pages = std::fs::read_to_string("/proc/self/statm")
        .ok()
        .and_then(|statm| statm.split(' ').next()?.parse::<u64>().ok())
        .unwrap_or(0);
    // SAFETY: sysconf with a valid name.
    let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    pages * u64::try_from(page).unwrap_or(0)
}

/// An error when this process has a second thread, which a library may
/// have started before `main`: what shuts this one in would leave that
/// one free.
fn one_thread() -> Result<(), String> {
    match std::fs::read_dir("/proc/self/task").map(Iterator::count) {
        Ok(1) => Ok(()),
        Ok(threads) => Err(format!("{threads} threads run already")),
        Err(e) => Err(format!("the threads cannot be counted: {e}")),
    }
}

/// Closes every descriptor but the standard streams, moves to `/` and
/// caps what the process may use.
fn settle() {
    let mapped = mapped();
    // SAFETY: close_range only closes this process's descriptors.
    let closed = unsafe { libc::syscall(libc::SYS_close_range, 3u32, u32::MAX, 0u32) };
    if closed != 0 {
        // Kernels before 5.9.
        for fd in 3..4096 {
            // SAFETY: closing a descriptor that is not open is harmless.
            unsafe { libc::close(fd) };
        }
    }
    // SAFETY: a valid, NUL-terminated path.
    unsafe { libc::chdir(c"/".as_ptr()) };
    let cap = |resource, value: u64| {
        let limit = libc::rlimit {
            rlim_cur: value as libc::rlim_t,
            rlim_max: value as libc::rlim_t,
        };
        // SAFETY: setrlimit with a valid resource and a pointer to a
        // live rlimit; it only lowers this process's own limits.
        unsafe { libc::setrlimit(resource, &limit) };
    };
    cap(libc::RLIMIT_AS, mapped + WORKER_MEMORY);
    cap(libc::RLIMIT_CPU, WORKER_CPU_SECONDS);
    // It writes no file and opens none beyond its standard streams.
    cap(libc::RLIMIT_FSIZE, 0);
    // The standard streams and the Landlock ruleset while it is made.
    cap(libc::RLIMIT_NOFILE, 4);
}

/// Gives up gaining privileges (by running a setuid program, say): what
/// Landlock and a seccomp filter need of an unprivileged process.
fn no_new_privileges() -> Result<(), String> {
    // SAFETY: prctl with integer arguments.
    match unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } {
        0 => Ok(()),
        _ => Err(format!("no_new_privs: {}", std::io::Error::last_os_error())),
    }
}

/// Has Landlock deny this process every file and, from Landlock's
/// fourth version, TCP; from the sixth, signals and abstract sockets
/// outside it. The Landlock version, or None where the kernel has none.
fn landlock() -> Option<i64> {
    const VERSION: u32 = 1;
    // SAFETY: asks the Landlock version; no memory is passed.
    let abi = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<u8>(),
            0usize,
            VERSION,
        )
    };
    if abi < 1 {
        return None;
    }
    let files: u64 = match abi {
        1 => (1 << 13) - 1,
        2 => (1 << 14) - 1,
        3 | 4 => (1 << 15) - 1,
        _ => (1 << 16) - 1,
    };
    let network: u64 = if abi >= 4 { 0b11 } else { 0 };
    let scoped: u64 = if abi >= 6 { 0b11 } else { 0 };
    let attr = [files, network, scoped];
    let size = match abi {
        1..=3 => 8usize,
        4 | 5 => 16,
        _ => 24,
    };
    // SAFETY: `attr` is live and at least `size` bytes long.
    let ruleset =
        unsafe { libc::syscall(libc::SYS_landlock_create_ruleset, attr.as_ptr(), size, 0u32) };
    if ruleset < 0 {
        return None;
    }
    // No rule: nothing handled is allowed.
    // SAFETY: a descriptor this just made.
    let restricted =
        unsafe { libc::syscall(libc::SYS_landlock_restrict_self, ruleset as i32, 0u32) };
    // SAFETY: the same descriptor, closed once.
    unsafe { libc::close(ruleset as i32) };
    (restricted == 0).then_some(abi)
}

#[cfg(target_arch = "x86_64")]
const ARCH: u32 = 0xC000_003E;
#[cfg(target_arch = "aarch64")]
const ARCH: u32 = 0xC000_00B7;

/// A seccomp filter that kills the process on any system call but
/// reading standard input, writing standard output and error, managing
/// memory, and ending.
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
fn seccomp() -> Result<(), String> {
    use libc::{
        BPF_ABS, BPF_JEQ, BPF_JMP, BPF_K, BPF_LD, BPF_RET, BPF_W, SECCOMP_RET_ALLOW,
        SECCOMP_RET_KILL_PROCESS, sock_filter, sock_fprog,
    };
    let simple = [
        libc::SYS_mmap,
        libc::SYS_munmap,
        libc::SYS_mremap,
        libc::SYS_brk,
        libc::SYS_madvise,
        libc::SYS_mprotect,
        libc::SYS_futex,
        libc::SYS_rt_sigreturn,
        libc::SYS_rt_sigprocmask,
        libc::SYS_rt_sigaction,
        libc::SYS_sigaltstack,
        libc::SYS_clock_gettime,
        libc::SYS_getrandom,
        libc::SYS_sched_yield,
        libc::SYS_close,
        libc::SYS_exit,
        libc::SYS_exit_group,
    ];
    let load = |offset: u32| sock_filter {
        code: (BPF_LD | BPF_W | BPF_ABS) as u16,
        jt: 0,
        jf: 0,
        k: offset,
    };
    let jeq = |value: u32, jt: u8, jf: u8| sock_filter {
        code: (BPF_JMP | BPF_JEQ | BPF_K) as u16,
        jt,
        jf,
        k: value,
    };
    let ret = |value: u32| sock_filter {
        code: (BPF_RET | BPF_K) as u16,
        jt: 0,
        jf: 0,
        k: value,
    };
    // struct seccomp_data: nr at 0, arch at 4, the first argument's low
    // half at 16 (little-endian).
    const NR: u32 = 0;
    const ARCH_AT: u32 = 4;
    const FIRST_ARGUMENT: u32 = 16;
    let n = simple.len();
    // Laid out as: arch check (3), number (1), the simple calls (n),
    // read (3), write (4), kill, allow.
    let at = 4 + n;
    let kill = at + 7;
    let allow = at + 8;
    let mut program = vec![
        load(ARCH_AT),
        jeq(ARCH, 1, 0),
        ret(SECCOMP_RET_KILL_PROCESS),
    ];
    program.push(load(NR));
    for (i, nr) in simple.iter().enumerate() {
        program.push(jeq(*nr as u32, (allow - (4 + i) - 1) as u8, 0));
    }
    // read: standard input only.
    program.push(jeq(libc::SYS_read as u32, 0, 2));
    program.push(load(FIRST_ARGUMENT));
    program.push(jeq(
        0,
        (allow - (at + 2) - 1) as u8,
        (kill - (at + 2) - 1) as u8,
    ));
    // write: standard output and error only.
    program.push(jeq(libc::SYS_write as u32, 0, 3));
    program.push(load(FIRST_ARGUMENT));
    program.push(jeq(1, (allow - (at + 5) - 1) as u8, 0));
    program.push(jeq(
        2,
        (allow - (at + 6) - 1) as u8,
        (kill - (at + 6) - 1) as u8,
    ));
    program.push(ret(SECCOMP_RET_KILL_PROCESS));
    program.push(ret(SECCOMP_RET_ALLOW));
    debug_assert_eq!(program.len(), allow + 1);
    let filter = sock_fprog {
        len: program.len() as u16,
        filter: program.as_mut_ptr(),
    };
    // SAFETY: `filter` points to `program`, which is live; the kernel
    // copies it. Set with prctl, which container profiles allow where
    // they may not allow seccomp(2).
    let set = unsafe {
        libc::prctl(
            libc::PR_SET_SECCOMP,
            libc::SECCOMP_MODE_FILTER,
            &filter as *const sock_fprog,
            0,
            0,
        )
    };
    match set {
        0 => Ok(()),
        _ => Err(format!("seccomp: {}", std::io::Error::last_os_error())),
    }
}

#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
fn seccomp() -> Result<(), String> {
    Err("no seccomp filter for this processor".to_owned())
}

pub(super) fn confine() -> Result<(), String> {
    one_thread()?;
    settle();
    no_new_privileges()?;
    landlock();
    seccomp()
}

/// With Landlock alone, lists `/` and connects to a local port: 0 when both
/// are denied, 1 when either is allowed, 5 where the kernel has no Landlock.
pub(super) fn probe_landlock() -> i32 {
    settle();
    if no_new_privileges().is_err() {
        return crate::exit::NO_SANDBOX;
    }
    let Some(abi) = landlock() else {
        return 5;
    };
    let listed = std::fs::read_dir("/").is_ok();
    // Refused by Landlock, not by the port: nothing listens on the discard
    // port, so an allowed connect is refused by the kernel with another
    // error.
    let connected = abi >= 4
        && std::net::TcpStream::connect(("127.0.0.1", 9))
            .err()
            .is_none_or(|e| e.kind() != std::io::ErrorKind::PermissionDenied);
    println!("landlock {abi} listed {listed} connected {connected}");
    i32::from(listed || connected)
}
