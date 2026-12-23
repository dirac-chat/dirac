//! What starts the thumbnail worker for an app that runs from a Windows
//! package (`start::windows`). It is a program of its own, not the worker or
//! the app: the worker may link nothing of `start`, and Windows takes a
//! program in the package's folder for a part of the package, so the app runs
//! this one from a copy outside of it.

#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
fn main() {
    std::process::exit(dirac_thumbnails::start::run_as_relay(std::env::args_os()));
}

#[cfg(not(windows))]
fn main() {
    std::process::exit(dirac_thumbnails::exit::BAD_REQUEST);
}
