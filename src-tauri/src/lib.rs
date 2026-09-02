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

    let builder = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // Native HTTP client so the webview can download cross-origin media
        // (link-preview / linked images) without hitting the CORS wall.
        .plugin(tauri_plugin_http::init());

    // Android share-to-chat: the sharetarget plugin queues incoming share
    // intents; plugin-fs lets the webview read the shared content:// bytes.
    // The connectivity plugin exposes the metered-network state (+ change
    // events) to the webview.
    #[cfg(target_os = "android")]
    let builder = builder
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_sharetarget::init())
        .plugin(tauri_plugin_connectivity::init());

    builder
        .run(context)
        .expect("error while running tauri application");
}
