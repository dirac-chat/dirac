#[cfg(mobile)]
mod media_permission;

#[cfg(mobile)]
#[tauri::mobile_entry_point]
pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn")),
        )
        .with_ansi(std::io::IsTerminal::is_terminal(&std::io::stderr()))
        .init();

    // Production builds load the UI from Tauri's own protocol, as on
    // desktop; the backend runs in this process (see main.rs).
    #[cfg_attr(not(debug_assertions), allow(unused_mut))]
    let mut context = tauri::generate_context!();

    let builder = tauri::Builder::default()
        .plugin(dirac_host_tauri::init(dirac_host_tauri::Options::default()));

    // Dev: point the webview at the Vite dev server over loopback. A USB-connected
    // device reaches it via `adb reverse` (set up by the Android dev script).
    // Tauri otherwise picks a network address the phone may not be able to reach.
    // DIRAC_DEV_URL is injected at build time by the dev wrapper.
    #[cfg(debug_assertions)]
    let builder = {
        let dev_url = option_env!("DIRAC_DEV_URL").unwrap_or("http://localhost:9080");
        context.config_mut().app.windows[0].url =
            tauri::WebviewUrl::External(dev_url.parse().unwrap());
        // That page is remote to Tauri, so it gets the window's permissions
        // here, in debug builds only: a release build grants nothing to any
        // page on a port.
        let capability = dev_server_capability(dev_url);
        builder.setup(move |app| {
            use tauri::Manager;
            app.add_capability(capability)?;
            Ok(())
        })
    };

    // The microphone and camera for the app's page while a call runs, and
    // the camera while the QR scanner is open (see media_permission).
    let builder = builder
        .invoke_handler(tauri::generate_handler![
            media_permission::capture_begin,
            media_permission::capture_end
        ])
        .on_page_load(|_, payload| media_permission::page_loaded(payload))
        .on_permission_request(media_permission::on_mobile);

    let builder = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // Native HTTP client so the webview can download cross-origin media
        // (link-preview / linked images) without hitting the CORS wall.
        .plugin(tauri_plugin_http::init());

    // Android share-to-chat: the sharetarget plugin queues incoming share
    // intents and copies their files into the app's cache for the backend.
    // The connectivity plugin exposes the metered-network state (+ change
    // events) to the webview.
    #[cfg(target_os = "android")]
    let builder = builder
        .plugin(tauri_plugin_sharetarget::init())
        .plugin(tauri_plugin_connectivity::init());

    builder
        .run(context)
        .expect("error while running tauri application");
}

/// The mobile window's capability, for the dev server's page.
#[cfg(all(mobile, debug_assertions))]
fn dev_server_capability(dev_url: &str) -> String {
    let mut capability: serde_json::Value =
        serde_json::from_str(include_str!("../capabilities/mobile-window.json"))
            .expect("the mobile window's capability is JSON");
    capability["identifier"] = "dev-server".into();
    capability["description"] = "The mobile window's permissions for the dev server's page.".into();
    capability["remote"] = serde_json::json!({
        "urls": [dev_url, "http://localhost:9080", "http://127.0.0.1:9080"],
    });
    capability.to_string()
}
