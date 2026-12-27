pub mod navigation;

#[cfg(mobile)]
mod media_permission;

#[cfg(target_os = "android")]
mod android_log;

#[cfg(target_os = "ios")]
mod ios_log;

#[cfg(any(target_os = "ios", test))]
mod ios_webview;

/// What the backend and the Matrix SDK log goes to stderr, filtered by
/// RUST_LOG (warnings and errors by default, and how the backend started in
/// this process). Once per process: on Android loading the library already
/// did (`android_log`).
#[cfg(mobile)]
fn init_logging() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
                tracing_subscriber::EnvFilter::new("warn,dirac_host_tauri=info")
            }),
        )
        .with_ansi(std::io::IsTerminal::is_terminal(&std::io::stderr()))
        .with_writer(|| {
            #[cfg(target_os = "ios")]
            return dirac_host_tauri::Redacting(ios_log::Log);
            #[cfg(not(target_os = "ios"))]
            dirac_host_tauri::Redacting(std::io::stderr())
        })
        .try_init();
}

#[cfg(mobile)]
#[tauri::mobile_entry_point]
pub fn run() {
    // Before anything of Tauri's (see main.rs).
    dirac_host_tauri::install_runtime();

    init_logging();

    // Production builds load the UI from Tauri's own protocol, as on
    // desktop; the backend runs in this process (see main.rs).
    let mut context = tauri::generate_context!();
    let inspectable = webview_inspectable(
        &context.config().identifier,
        cfg!(debug_assertions),
        option_env!("DIRAC_WEBVIEW_INSPECTION"),
    );
    context.config_mut().app.windows[0].devtools = Some(inspectable);
    #[cfg(target_os = "ios")]
    if let Some(user_agent) = ios_webview::user_agent() {
        context.config_mut().app.windows[0].user_agent = Some(user_agent.to_owned());
    }

    let builder = tauri::Builder::default()
        .plugin(dirac_host_tauri::init(dirac_host_tauri::Options::default()));
    // The page's process may end while the app is off the screen.
    #[cfg(target_os = "ios")]
    let builder = builder.on_web_content_process_terminate(dirac_host_tauri::ios::page_ended);

    // Dev: point the webview at the Vite dev server over loopback. A USB-connected
    // device reaches it via `adb reverse` (set up by the Android dev script).
    // Tauri otherwise picks a network address the phone may not be able to reach.
    // DIRAC_DEV_URL is injected at build time by the dev wrapper. A debug
    // build for iOS shows the page it is packed with, as a release build does.
    #[cfg(all(debug_assertions, target_os = "android"))]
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
            media_permission::capture_loaded,
            media_permission::capture_end
        ])
        .on_page_load(|webview, payload| {
            #[cfg(target_os = "ios")]
            if payload.event() == tauri::webview::PageLoadEvent::Finished {
                ios_webview::settle(webview);
            }
            media_permission::page_loaded(webview, payload);
        })
        .on_permission_request(media_permission::on_mobile);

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
        .plugin(tauri_plugin_connectivity::init())
        .plugin(tauri_plugin_notifier::init())
        .plugin(tauri_plugin_call::init());
    #[cfg(all(target_os = "android", feature = "own-calls"))]
    let builder = builder
        .plugin(tauri_plugin_own_calls::init())
        .plugin(own_calls_capability());

    // The system's call screen and the sound of a call, and notifications.
    #[cfg(target_os = "ios")]
    let builder = builder
        .plugin(tauri_plugin_call::init())
        .plugin(tauri_plugin_notifier::init());
    #[cfg(all(target_os = "ios", feature = "own-calls"))]
    let builder = builder
        .plugin(tauri_plugin_own_calls::init())
        .plugin(own_calls_capability());

    builder
        .run(context)
        .expect("error while running tauri application");
}

/// Lets the mobile window's page use `own-calls`. Its permissions are only
/// there in a build with that plugin, so no file in `capabilities/` can name
/// them.
#[cfg(all(mobile, feature = "own-calls"))]
fn own_calls_capability<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    use tauri::Manager;
    tauri::plugin::Builder::new("own-calls-capability")
        .setup(|app, _| {
            let capability = serde_json::json!({
                "identifier": "own-calls",
                "windows": ["main"],
                "permissions": ["own-calls:default"],
            });
            app.add_capability(capability.to_string())?;
            Ok(())
        })
        .build()
}

/// The mobile window's capability, for the dev server's page.
#[cfg(all(target_os = "android", debug_assertions))]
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
/// may attach to the app's webview, as the Android suite does. Whoever
/// attaches can do all the page can, with every account's session and keys,
/// so only the test build may, and only when its build asks for it: a debug
/// build, or a release build made with `DIRAC_WEBVIEW_INSPECTION=1` (the
/// Android suite's, and `scripts/build-android.ps1`). The test builds from CI,
/// which people sign in to with their real accounts, never set it; any other
/// build, whatever it is called, keeps it shut.
#[cfg_attr(not(mobile), allow(dead_code))]
fn webview_inspectable(identifier: &str, debug: bool, requested: Option<&str>) -> bool {
    identifier == TEST_IDENTIFIER && (debug || requested == Some("1"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_test_builds_that_ask_let_a_computer_attach_to_the_webview() {
        // A debug build, or a release build made with the flag.
        assert!(webview_inspectable("chat.dirac.dev", true, None));
        assert!(webview_inspectable("chat.dirac.dev", false, Some("1")));
        // A release build without it, as CI makes them, or with anything else.
        for requested in [
            None,
            Some("0"),
            Some(""),
            Some("true"),
            Some("1 "),
            Some("yes"),
        ] {
            assert!(
                !webview_inspectable("chat.dirac.dev", false, requested),
                "{requested:?}"
            );
        }
        for other in [
            "chat.dirac",
            "chat.dirac.beta",
            "chat.dirac.dev2",
            "Chat.Dirac.Dev",
            "",
        ] {
            for debug in [false, true] {
                assert!(!webview_inspectable(other, debug, Some("1")), "{other}");
            }
        }
        // The app users install is not the test build, which is the one the
        // dev configuration builds.
        let config = |text: &str| serde_json::from_str::<serde_json::Value>(text).unwrap();
        let production = config(include_str!("../tauri.conf.json"));
        assert!(!webview_inspectable(
            production["identifier"].as_str().unwrap(),
            true,
            Some("1")
        ));
        let test = config(include_str!("../tauri.dev.conf.json"));
        assert_eq!(test["identifier"], TEST_IDENTIFIER);
    }

    /// Parses a scope entry as the http plugin does: a pattern without a
    /// path, query or fragment matches any.
    fn http_pattern(text: &str) -> urlpattern::UrlPattern {
        let mut init =
            urlpattern::UrlPatternInit::parse_constructor_string::<regex::Regex>(text, None)
                .unwrap_or_else(|err| panic!("{text}: {err}"));
        if init.search.as_deref().is_none_or(str::is_empty) {
            init.search = Some("*".to_owned());
        }
        if init.hash.as_deref().is_none_or(str::is_empty) {
            init.hash = Some("*".to_owned());
        }
        if init
            .pathname
            .as_deref()
            .is_none_or(|p| p.is_empty() || p == "/")
        {
            init.pathname = Some("*".to_owned());
        }
        urlpattern::UrlPattern::parse(init, Default::default())
            .unwrap_or_else(|err| panic!("{text}: {err}"))
    }

    #[test]
    fn the_page_reaches_other_sites_and_opens_links_only() {
        for (name, text) in [
            (
                "main-window",
                include_str!("../capabilities/main-window.json"),
            ),
            (
                "mobile-window",
                include_str!("../capabilities/mobile-window.json"),
            ),
            (
                "ios-window",
                include_str!("../capabilities/ios-window.json"),
            ),
        ] {
            let capability: serde_json::Value = serde_json::from_str(text).unwrap();
            let permissions = capability["permissions"].as_array().unwrap();
            // The page opens links in the browser and does not show files
            // in the file manager.
            let named: Vec<&str> = permissions.iter().filter_map(|p| p.as_str()).collect();
            assert!(named.contains(&"opener:allow-open-url"), "{name}");
            assert!(named.contains(&"opener:allow-default-urls"), "{name}");
            assert!(
                !named
                    .iter()
                    .any(|p| *p == "opener:default" || p.contains("reveal")),
                "{name}"
            );

            // The mobile apps have no native HTTP client for the page: the
            // backend fetches what the page cannot, under its own rules.
            let http = permissions.iter().find(|p| {
                p.as_str()
                    .or_else(|| p["identifier"].as_str())
                    .is_some_and(|id| id.starts_with("http:"))
            });
            if name != "main-window" {
                assert!(http.is_none(), "{name}: {http:?}");
                continue;
            }
            let http = http.unwrap();
            let entries = |key: &str| -> Vec<urlpattern::UrlPattern> {
                http[key]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|entry| http_pattern(entry["url"].as_str().unwrap()))
                    .collect()
            };
            assert!(http.get("deny").is_none(), "{name}");
            let allow = entries("allow");
            let allowed = |address: &str| {
                let url: tauri::Url = address.parse().unwrap();
                let test = |p: &urlpattern::UrlPattern| {
                    p.test(urlpattern::UrlPatternMatchInput::Url(url.clone()))
                        .unwrap_or_default()
                };
                allow.iter().any(test)
            };
            // A linked picture, from any site: on the internet, or on the
            // home network where a server sends no CORS headers, as before.
            for address in [
                "https://example.org/picture.png",
                "http://cdn.example.com/a/b.jpg?size=large",
                "https://192.0.2.10/picture.png",
                "http://192.168.50.20/picture.png",
                "http://10.0.0.1/picture.png",
                "http://printer.local/scan.jpg",
            ] {
                assert!(allowed(address), "{name}: {address}");
            }
            // Only the web.
            for address in ["file:///etc/passwd", "ftp://example.org/x"] {
                assert!(!allowed(address), "{name}: {address}");
            }
        }
    }
}
