//! Logging in a process Android started without the activity.
//!
//! tao sends the app's standard output and error to the system log when the
//! first activity is created; a process started for a push has none, and
//! what the backend logs would go nowhere. Loading the library does the same
//! here, for every process, before anything else runs; tao's own pipe takes
//! over once an activity exists.

use std::{
    ffi::{c_char, c_int, c_void, CString},
    fs::File,
    io::{BufRead, BufReader},
    os::fd::FromRawFd,
};

#[link(name = "log")]
extern "C" {
    fn __android_log_write(priority: c_int, tag: *const c_char, text: *const c_char) -> c_int;
}

/// Android's `ANDROID_LOG_INFO`.
const INFO: c_int = 4;

/// Called by the Java VM when the library is loaded, before any of its
/// native methods.
#[no_mangle]
pub extern "system" fn JNI_OnLoad(_vm: *mut c_void, _reserved: *mut c_void) -> jni::sys::jint {
    #[cfg(feature = "own-calls")]
    quiet::start();
    stderr_to_log();
    crate::init_logging();
    jni::sys::JNI_VERSION_1_6
}

/// Points standard output and error at a pipe whose lines go to the system
/// log.
fn stderr_to_log() {
    let mut fds = [0 as c_int; 2];
    // SAFETY: a fresh pipe, whose write end replaces the standard streams;
    // the read end is owned by the thread below alone.
    unsafe {
        if libc::pipe(fds.as_mut_ptr()) != 0 {
            return;
        }
        libc::dup2(fds[1], libc::STDOUT_FILENO);
        libc::dup2(fds[1], libc::STDERR_FILENO);
        libc::close(fds[1]);
    }
    // SAFETY: the read end of the pipe just made, owned from here on.
    let reader = unsafe { File::from_raw_fd(fds[0]) };
    let _ = std::thread::Builder::new()
        .name("dirac-log".into())
        .spawn(move || {
            let tag = c"Dirac";
            // Ends when nothing writes to the pipe any more: tao has put its
            // own in its place.
            for line in BufReader::new(reader).lines() {
                let Ok(line) = line else { break };
                if let Ok(text) = CString::new(line) {
                    // SAFETY: two valid C strings.
                    unsafe { __android_log_write(INFO, tag.as_ptr(), text.as_ptr()) };
                }
            }
        });
}

/// In a test build with our own calls only its own lines go to the system
/// log: that log is read on somebody's phone, and WebRTC and the SDK write
/// names of people, rooms and servers there. WebRTC 150 cannot be told to be
/// quiet: it asks a level nothing sets. All that this process writes comes
/// by here, from Android 11 on. A test that reads the rest as well sets
/// `setprop log.tag.dirac-all DEBUG` before the app starts.
#[cfg(feature = "own-calls")]
mod quiet {
    use std::ffi::{c_char, c_void, CStr};

    /// liblog's `__android_log_message`.
    #[repr(C)]
    struct Message {
        size: usize,
        buffer: i32,
        priority: i32,
        tag: *const c_char,
        file: *const c_char,
        line: u32,
        text: *const c_char,
    }

    type Logger = unsafe extern "C" fn(*const Message);

    /// The calls' own lines, those of their test screen, and what Java says
    /// of a crash.
    const HEARD: [&CStr; 3] = [c"dirac", c"OwnCallTest", c"AndroidRuntime"];

    static SYSTEM: std::sync::OnceLock<Logger> = std::sync::OnceLock::new();

    unsafe extern "C" fn heard(message: *const Message) {
        // SAFETY: liblog hands over a message that lives for this call; its
        // tag may be missing.
        unsafe {
            let tag = (*message).tag;
            if tag.is_null() || !HEARD.contains(&CStr::from_ptr(tag)) {
                return;
            }
            if let Some(system) = SYSTEM.get() {
                system(message);
            }
        }
    }

    fn say(text: &CStr) {
        // SAFETY: two valid C strings.
        unsafe { super::__android_log_write(super::INFO, c"dirac".as_ptr(), text.as_ptr()) };
    }

    /// Where the backend panicked, without its words, which can name anything.
    fn panicked(info: &std::panic::PanicHookInfo<'_>) {
        let at = info
            .location()
            .map(|at| format!("a panic at {}:{}", at.file(), at.line()));
        if let Ok(at) = std::ffi::CString::new(at.unwrap_or_else(|| "a panic".to_owned())) {
            say(&at);
        }
    }

    pub fn start() {
        let mut value = [0 as c_char; libc::PROP_VALUE_MAX as usize];
        // SAFETY: the name is a C string, and the value has the size asked for.
        // Both functions are liblog's since Android 11, of these types.
        unsafe {
            libc::__system_property_get(c"log.tag.dirac-all".as_ptr(), value.as_mut_ptr());
            if CStr::from_ptr(value.as_ptr()) == c"DEBUG" {
                return;
            }
            std::panic::set_hook(Box::new(panicked));
            let system = libc::dlsym(libc::RTLD_DEFAULT, c"__android_log_logd_logger".as_ptr());
            let set = libc::dlsym(libc::RTLD_DEFAULT, c"__android_log_set_logger".as_ptr());
            if system.is_null() || set.is_null() {
                say(c"what else this app writes goes to the log as well");
                return;
            }
            let _ = SYSTEM.set(std::mem::transmute::<*mut c_void, Logger>(system));
            std::mem::transmute::<*mut c_void, unsafe extern "C" fn(Logger)>(set)(heard);
        }
    }
}
