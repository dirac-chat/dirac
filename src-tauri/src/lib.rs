pub mod navigation;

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
    let mut context = tauri::generate_context!();
    let inspectable = webview_inspectable(&context.config().identifier);
    context.config_mut().app.windows[0].devtools = Some(inspectable);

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

    let builder = builder
        .plugin(navigation::init())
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

/// The identifier of the test build, which installs beside the app users
/// install (`tauri.dev.conf.json`).
const TEST_IDENTIFIER: &str = "chat.dirac.dev";

/// Whether a computer the phone is connected to (USB or wireless debugging)
/// may attach to the app's webview, as the Android suite does. Only the test
/// build may: whoever attaches can do all the page can, with every account's
/// session and keys, so any other build, whatever it is called, keeps it shut.
#[cfg_attr(not(mobile), allow(dead_code))]
fn webview_inspectable(identifier: &str) -> bool {
    identifier == TEST_IDENTIFIER
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_test_builds_let_a_computer_attach_to_the_webview() {
        assert!(webview_inspectable("chat.dirac.dev"));
        for other in [
            "chat.dirac",
            "chat.dirac.beta",
            "chat.dirac.dev2",
            "Chat.Dirac.Dev",
            "",
        ] {
            assert!(!webview_inspectable(other), "{other}");
        }
        // The app users install is not the test build, which is the one the
        // dev configuration builds.
        let config = |text: &str| serde_json::from_str::<serde_json::Value>(text).unwrap();
        let production = config(include_str!("../tauri.conf.json"));
        assert!(!webview_inspectable(
            production["identifier"].as_str().unwrap()
        ));
        let test = config(include_str!("../tauri.dev.conf.json"));
        assert_eq!(test["identifier"], TEST_IDENTIFIER);
    }
}
