#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

#[cfg(target_os = "macos")]
mod menu;

#[cfg(not(debug_assertions))]
use tauri::{utils::config::AppUrl, WindowUrl};

fn main() {
    #[cfg(not(debug_assertions))]
    let port = 44548;

    #[cfg(not(debug_assertions))]
    let mut context = tauri::generate_context!();
    #[cfg(debug_assertions)]
    let context = tauri::generate_context!();

    let builder = tauri::Builder::default();

    #[cfg(target_os = "macos")]
    let builder = builder.menu(menu::menu());

    // Only use localhost plugin in production builds.
    // In dev mode, Vite dev server handles serving.
    #[cfg(not(debug_assertions))]
    let builder = {
        let url = format!("http://localhost:{}", port).parse().unwrap();
        let window_url = WindowUrl::External(url);
        context.config_mut().build.dist_dir = AppUrl::Url(window_url.clone());
        context.config_mut().build.dev_path = AppUrl::Url(window_url.clone());
        builder.plugin(tauri_plugin_localhost::Builder::new(port).build())
    };

    builder
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .run(context)
        .expect("error while building tauri application")
}
