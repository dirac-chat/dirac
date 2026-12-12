//! The thumbnail worker as a program of its own: what the desktop app starts
//! on Windows, where a worker that is confined the whole way may link none of
//! what the app does, and what the tests here start everywhere. The server
//! and the desktop app on Linux and macOS are their own worker.

#![cfg_attr(windows, windows_subsystem = "windows")]

fn main() {
    let ended = dirac_thumbnails::run_as_worker(std::env::args_os())
        .unwrap_or(dirac_thumbnails::exit::BAD_REQUEST);
    std::process::exit(ended);
}
