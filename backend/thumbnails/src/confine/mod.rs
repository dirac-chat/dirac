//! How the worker is kept from everything but its standard streams, its
//! memory and its processor time. On Linux and macOS it shuts itself in
//! before it reads anything. On Windows a process cannot: it is started shut
//! in (`start::windows`), and here only makes sure of it.

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;

/// Shuts this process in, or makes sure that it is: an error where it cannot
/// be, and then nothing may be decoded.
pub(crate) fn confine() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    return linux::confine();
    #[cfg(target_os = "macos")]
    return macos::confine();
    #[cfg(windows)]
    return windows::confine();
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    Err("no confinement on this system".to_owned())
}

/// A test of the confinement that only this system has; None where it has no
/// such test.
pub(crate) fn probe(name: &str, value: &std::ffi::OsStr) -> Option<i32> {
    #[cfg(target_os = "linux")]
    {
        let _ = value;
        (name == "landlock").then(linux::probe_landlock)
    }
    #[cfg(target_os = "macos")]
    return macos::probe(name, value);
    #[cfg(windows)]
    return windows::probe(name, value);
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = (name, value);
        None
    }
}
