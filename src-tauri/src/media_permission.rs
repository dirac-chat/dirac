//! The webview's requests for the microphone, the camera and the screen.
//!
//! They are given without a prompt, but only to the app's own page and only
//! for what it has open and says so (`set_capture_open`): a call gets the
//! microphone, the camera and the screen, on the desktop while calls are not
//! disabled; the QR scanner of a verification gets the camera. Every other
//! request of these kinds is refused, and so is any of them from a page of
//! another origin. On Android a request given here still needs Android's own
//! permission, which the webview asks for.
//!
//! Neither Tauri nor the webviews' handlers tell which frame of the page
//! asks, so a request the page makes itself while a call is open is given
//! too; the call's frame is of the page's own origin.

use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(mobile)]
use std::sync::Mutex;

use tauri::webview::{PermissionKind, PermissionResponse};

/// Whether the web client has a call open.
static CALL_OPEN: AtomicBool = AtomicBool::new(false);
/// Whether the web client has the QR scanner open.
static SCAN_OPEN: AtomicBool = AtomicBool::new(false);
/// The page the webview last started to load, on Android. A request comes on
/// Android's main thread, where asking the webview for its address waits for
/// that same thread and times out.
#[cfg(mobile)]
static PAGE: Mutex<Option<tauri::Url>> = Mutex::new(None);

/// Notes the page the webview loads, for the requests it makes (Android).
#[cfg(mobile)]
pub fn page_loaded(url: &tauri::Url) {
    if let Ok(mut page) = PAGE.lock() {
        *page = Some(url.clone());
    }
}

/// The address of the page the webview shows.
fn page_url<R: tauri::Runtime>(webview: &tauri::Webview<R>) -> Option<tauri::Url> {
    #[cfg(mobile)]
    {
        let _ = webview;
        PAGE.lock().ok()?.clone()
    }
    #[cfg(not(mobile))]
    {
        webview.url().ok()
    }
}

/// Tells the shell what the web client has open that captures: `call` or
/// `scan`.
#[tauri::command]
pub fn set_capture_open(purpose: String, open: bool) {
    let flag = match purpose.as_str() {
        "call" => &CALL_OPEN,
        "scan" => &SCAN_OPEN,
        _ => return,
    };
    flag.store(open, Ordering::SeqCst);
}

/// What a page asks for.
#[derive(Clone, Copy, PartialEq)]
enum Capture {
    Microphone,
    Camera,
    Screen,
}

/// What a capture request gets, from what is known of it.
fn decide(
    capture: Capture,
    app_page: bool,
    call_open: bool,
    scan_open: bool,
    calls_disabled: bool,
) -> PermissionResponse {
    if app_page && call_open && !calls_disabled {
        PermissionResponse::Allow
    } else if app_page && scan_open && capture == Capture::Camera {
        PermissionResponse::Allow
    } else {
        PermissionResponse::Deny
    }
}

/// Whether the webview shows the app's own page: Tauri's protocol, or the
/// dev server in a debug build.
fn is_app_page<R: tauri::Runtime>(webview: &tauri::Webview<R>) -> bool {
    let Some(url) = page_url(webview) else {
        return false;
    };
    let own = match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        _ => false,
    };
    // A debug build's page comes from the dev server: the desktop's, or the
    // one an Android dev build is pointed at.
    #[cfg(debug_assertions)]
    {
        use tauri::Manager;
        let dev = webview.config().build.dev_url.iter().cloned().chain(
            [
                option_env!("DIRAC_DEV_URL"),
                Some("http://localhost:9080"),
                Some("http://127.0.0.1:9080"),
            ]
            .into_iter()
            .flatten()
            .filter_map(|url| url.parse().ok()),
        );
        if dev
            .into_iter()
            .any(|dev: tauri::Url| dev.origin() == url.origin())
        {
            return true;
        }
    }
    own
}

/// Answers a request of the main webview.
pub fn answer<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
    kind: PermissionKind,
    calls_disabled: bool,
) -> PermissionResponse {
    let capture = match kind {
        PermissionKind::Microphone => Capture::Microphone,
        PermissionKind::Camera => Capture::Camera,
        PermissionKind::DisplayCapture => Capture::Screen,
        _ => return PermissionResponse::Default,
    };
    decide(
        capture,
        is_app_page(webview),
        CALL_OPEN.load(Ordering::SeqCst),
        SCAN_OPEN.load(Ordering::SeqCst),
        calls_disabled,
    )
}

/// The handler on Android, where calls cannot be disabled.
#[cfg(mobile)]
pub fn on_mobile<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    kind: PermissionKind,
) -> PermissionResponse {
    answer(&webview, kind, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allowed(response: PermissionResponse) -> bool {
        matches!(response, PermissionResponse::Allow)
    }

    #[test]
    fn capture_is_given_to_the_app_only_for_what_it_has_open() {
        use Capture::*;
        for capture in [Microphone, Camera, Screen] {
            assert!(allowed(decide(capture, true, true, false, false)));
            // Nothing open, or calls disabled: refused.
            assert!(!allowed(decide(capture, true, false, false, false)));
            assert!(!allowed(decide(capture, true, true, false, true)));
            // Another origin in the main webview: refused, call or not.
            assert!(!allowed(decide(capture, false, true, true, false)));
        }
        // The QR scanner gets the camera alone.
        assert!(allowed(decide(Camera, true, false, true, false)));
        assert!(!allowed(decide(Microphone, true, false, true, false)));
        assert!(!allowed(decide(Screen, true, false, true, false)));
    }
}
