//! The app's thumbnail worker on Windows (backend/thumbnails): a program of
//! its own, because it is started without what the app's libraries need.

#![cfg_attr(windows, windows_subsystem = "windows")]

fn main() {
    let ended = dirac_thumbnails::run_as_worker(std::env::args_os())
        .unwrap_or(dirac_thumbnails::exit::BAD_REQUEST);
    std::process::exit(ended);
}
