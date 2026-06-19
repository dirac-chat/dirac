#[cfg(mobile)]
#[tauri::mobile_entry_point]
pub fn run() {
    // Production behavior is unchanged: serve bundled assets via the localhost
    // plugin at localhost:44548. Mirrors the desktop path in main.rs.
    let mut context = tauri::generate_context!();

    let builder = tauri::Builder::default();

    #[cfg(not(debug_assertions))]
    let builder = {
        let port = 44548;
        let url = format!("http://localhost:{}", port).parse().unwrap();
        context.config_mut().app.windows[0].url = tauri::WebviewUrl::External(url);
        builder.plugin(tauri_plugin_localhost::Builder::new(port).build())
    };

    // Dev: point the webview at the Vite dev server over loopback. A USB-connected
    // device reaches it via `adb reverse` (set up by .dev-local/android-dev.sh).
    // Tauri otherwise auto-selects WSL's eth0 IP, which the phone can't route to.
    // DIRAC_DEV_URL is injected at build time by the dev wrapper.
    #[cfg(debug_assertions)]
    {
        let dev_url = option_env!("DIRAC_DEV_URL").unwrap_or("http://localhost:9080");
        context.config_mut().app.windows[0].url =
            tauri::WebviewUrl::External(dev_url.parse().unwrap());
    }

    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .run(context)
        .expect("error while running tauri application");
}
