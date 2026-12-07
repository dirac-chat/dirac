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
