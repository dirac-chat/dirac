//! Keeps the app's windows on the app. A page that leaves the app's origin
//! would show another site in the app's window, with no address bar to tell
//! the user where they are: such a navigation is refused, and the page is
//! told, so that it can offer to open the address in the browser instead.

use tauri::{
    plugin::{Builder, TauriPlugin},
    Config, Emitter, EventTarget, Manager, Runtime, Url, WebviewUrl,
};

/// The window that shows a homeserver's own pages for single sign-on, which
/// decides on its navigations itself (`desktop.rs`).
const OWN_RULES: &[&str] = &["sso"];

/// Pages of other sites that the app's pages show in frames. On Linux and
/// macOS a window is asked about the navigations of its frames as well, and
/// cannot tell them from its own.
const FRAMED: &[&str] = &["https://www.youtube-nocookie.com"];

/// The event a page gets, with the address, when it was kept from leaving.
pub const REFUSED: &str = "navigation-refused";

/// The addresses the app's pages come from: Tauri's own (`tauri://localhost`
/// on Linux and macOS, `http://tauri.localhost` on Windows and Android), and
/// in a development build the server it names.
pub fn app_pages(config: &Config) -> Vec<Url> {
    let mut pages: Vec<Url> = [
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
    ]
    .iter()
    .map(|page| page.parse().expect("an address"))
    .collect();
    if tauri::is_dev() {
        pages.extend(config.build.dev_url.clone());
    }
    for window in &config.app.windows {
        if let WebviewUrl::External(url) = &window.url {
            pages.push(url.clone());
        }
    }
    pages
}

fn same_site(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

/// Whether a window of the app may go to `url`: a page of the app, a frame's
/// blank or inline document, a blob of the app's, or a site in [FRAMED].
pub fn allowed(url: &Url, pages: &[Url]) -> bool {
    let of_the_app = |url: &Url| pages.iter().any(|page| same_site(url, page));
    match url.scheme() {
        "about" => matches!(url.path(), "blank" | "srcdoc"),
        "blob" => Url::parse(url.path()).is_ok_and(|inner| of_the_app(&inner)),
        _ => {
            of_the_app(url)
                || FRAMED
                    .iter()
                    .any(|site| same_site(url, &site.parse().expect("an address")))
        }
    }
}

/// Whether a refused address is one the page may offer to open elsewhere.
fn openable(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https" | "mailto" | "tel")
}

/// The plugin: every window but those in [OWN_RULES] stays on the app.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("navigation-guard")
        .on_navigation(|webview, url| {
            if OWN_RULES.contains(&webview.label()) {
                return true;
            }
            let pages = app_pages(&webview.app_handle().config());
            if allowed(url, &pages) {
                return true;
            }
            eprintln!(
                "kept the {} window on the app instead of a {} address",
                webview.label(),
                url.scheme()
            );
            if openable(url) {
                let _ =
                    webview.emit_to(EventTarget::webview(webview.label()), REFUSED, url.as_str());
            }
            false
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(text: &str) -> Url {
        text.parse().unwrap()
    }

    #[test]
    fn a_window_stays_on_the_app() {
        let pages = vec![
            url("tauri://localhost"),
            url("http://tauri.localhost"),
            url("http://localhost:8080"),
        ];
        for page in [
            "tauri://localhost/",
            "tauri://localhost/index.html#/home/",
            "http://tauri.localhost/public/element-call/index.html?x=1",
            "http://localhost:8080/login",
            "about:blank",
            "about:srcdoc",
            "blob:tauri://localhost/0b6f2b1e-6c47-4a6e-9a43-1d9c2a1b5c3d",
            "https://www.youtube-nocookie.com/embed/abc",
        ] {
            assert!(allowed(&url(page), &pages), "{page}");
        }
        for elsewhere in [
            "https://example.org/",
            "http://localhost:8081/",
            "https://tauri.localhost.example.org/",
            "tauri://localhost.example.org/",
            "http://evil.example/?tauri://localhost",
            "data:text/html,<p>hi</p>",
            "about:config",
            "blob:https://example.org/0b6f2b1e",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://www.youtube.com/watch?v=abc",
        ] {
            assert!(!allowed(&url(elsewhere), &pages), "{elsewhere}");
        }
    }

    #[test]
    fn only_web_addresses_are_offered_to_the_browser() {
        for address in [
            "https://example.org/",
            "http://example.org/",
            "mailto:a@example.org",
            "tel:+15555550100",
        ] {
            assert!(openable(&url(address)), "{address}");
        }
        for address in [
            "file:///etc/passwd",
            "data:text/plain,x",
            "ftp://example.org/",
        ] {
            assert!(!openable(&url(address)), "{address}");
        }
    }

    #[test]
    fn a_release_allows_tauri_s_own_pages_only() {
        let config: Config = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let pages = app_pages(&config);
        assert!(allowed(&url("tauri://localhost/"), &pages));
        assert!(allowed(&url("http://tauri.localhost/"), &pages));
        // The dev server is a page of the app in a development build alone.
        assert_eq!(
            allowed(&url("http://localhost:8080/"), &pages),
            tauri::is_dev()
        );
    }
}
