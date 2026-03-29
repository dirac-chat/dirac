#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

#[cfg(target_os = "macos")]
mod menu;

use tauri::{scope::ipc::RemoteDomainAccessScope, utils::config::AppUrl, Manager, WindowUrl};

fn main() {
    let port = 44548;

    let mut context = tauri::generate_context!();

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
        .setup(|app| {
            app.ipc_scope().configure_remote_access(
                RemoteDomainAccessScope::new("localhost")
                    .allow_on_scheme("http")
                    .add_window("main")
                    .enable_tauri_api(),
            );
            Ok(())
        })
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .run(context)
        .expect("error while building tauri application")
}
