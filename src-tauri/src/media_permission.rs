//! The webview's requests for the microphone, the camera and the screen.
//!
//! They are given without a prompt, but only to the app's own page and only
//! while what captures is running there: a call, from the moment the web
//! client starts it to the moment it ends, fails, shows its error screen or
//! is torn down, and the QR scanner of a verification while it is open. The
//! web client takes a grant for each (`capture_begin`) and gives it back
//! (`capture_end`); a grant also ends with the page: when the webview starts
//! to load a page (a reload, a navigation, the page that comes after a lost
//! renderer) every grant is gone. A video call gets the microphone, the
//! camera and the screen, a voice call the microphone and the screen, on the
//! desktop while calls are not disabled; the scanner gets the camera. Every
//! other request of these kinds is refused, and so is any of them from a
//! page of another origin. On Android a request given here still needs
//! Android's own permission, which the webview asks for.
//!
//! Neither Tauri nor the webviews' handlers tell which frame of the page
//! asks, so a request the page makes itself while a call runs is given too;
//! the call's frame is of the page's own origin.

use std::sync::Mutex;

use tauri::webview::{PermissionKind, PermissionResponse};

/// What captures on the page now.
#[derive(Clone, Copy, Default)]
struct Grants {
    /// The call that runs, and whether it is a video call.
    call: Option<(u64, bool)>,
    /// The QR scanner that is open.
    scan: Option<u64>,
    /// The last grant made.
    last: u64,
}

static GRANTS: Mutex<Grants> = Mutex::new(Grants {
    call: None,
    scan: None,
    last: 0,
});

fn grants() -> std::sync::MutexGuard<'static, Grants> {
    GRANTS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The page the webview last started to load, on Android. A request comes on
/// Android's main thread, where asking the webview for its address waits for
/// that same thread and times out.
#[cfg(mobile)]
static PAGE: Mutex<Option<tauri::Url>> = Mutex::new(None);

/// The webview starts to load a page: whatever the page before had open, it
/// captures no more.
pub fn page_started() {
    let mut grants = grants();
    grants.call = None;
    grants.scan = None;
}

/// Notes the page the webview loads, for the requests it makes (Android),
/// and ends the grants of the page before when a load starts.
#[cfg(mobile)]
pub fn page_loaded(payload: &tauri::webview::PageLoadPayload<'_>) {
    if payload.event() == tauri::webview::PageLoadEvent::Started {
        page_started();
    }
    if let Ok(mut page) = PAGE.lock() {
        *page = Some(payload.url().clone());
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

/// Takes a grant for what starts to capture on the page: `call` (with
/// `video` for a video call) or `scan`. A new call's grant replaces the one
/// before. Answers the grant's number, for `capture_end`.
#[tauri::command]
pub fn capture_begin(purpose: String, video: bool) -> Result<u64, String> {
    let mut grants = grants();
    grants.last += 1;
    let grant = grants.last;
    match purpose.as_str() {
        "call" => grants.call = Some((grant, video)),
        "scan" => grants.scan = Some(grant),
        _ => return Err(format!("nothing captures for {purpose}")),
    }
    Ok(grant)
}

/// Gives a grant back: what it was for has ended. A grant replaced since, or
/// ended with its page, is gone already.
#[tauri::command]
pub fn capture_end(grant: u64) {
    let mut grants = grants();
    if grants.call.is_some_and(|(call, _)| call == grant) {
        grants.call = None;
    }
    if grants.scan == Some(grant) {
        grants.scan = None;
    }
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
    grants: Grants,
    calls_disabled: bool,
) -> PermissionResponse {
    if !app_page {
        return PermissionResponse::Deny;
    }
    let call = grants
        .call
        .filter(|_| !calls_disabled)
        .map(|(_, video)| video);
    let allowed = match capture {
        Capture::Microphone | Capture::Screen => call.is_some(),
        Capture::Camera => call == Some(true) || grants.scan.is_some(),
    };
    if allowed {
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
    decide(capture, is_app_page(webview), *grants(), calls_disabled)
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

    fn with(call: Option<bool>, scan: bool) -> Grants {
        Grants {
            call: call.map(|video| (1, video)),
            scan: scan.then_some(2),
            last: 2,
        }
    }

    #[test]
    fn capture_is_given_to_the_app_only_for_what_runs() {
        use Capture::*;
        let video = with(Some(true), false);
        let voice = with(Some(false), false);
        let scan = with(None, true);
        let nothing = with(None, false);
        for capture in [Microphone, Camera, Screen] {
            assert!(allowed(decide(capture, true, video, false)));
            // Nothing running, or calls disabled: refused.
            assert!(!allowed(decide(capture, true, nothing, false)));
            assert!(!allowed(decide(capture, true, video, true)));
            // Another origin in the main webview: refused, call or not.
            assert!(!allowed(decide(
                capture,
                false,
                with(Some(true), true),
                false
            )));
        }
        // A voice call gets no camera.
        assert!(allowed(decide(Microphone, true, voice, false)));
        assert!(allowed(decide(Screen, true, voice, false)));
        assert!(!allowed(decide(Camera, true, voice, false)));
        // The QR scanner gets the camera alone.
        assert!(allowed(decide(Camera, true, scan, false)));
        assert!(!allowed(decide(Microphone, true, scan, false)));
        assert!(!allowed(decide(Screen, true, scan, false)));
    }

    /// One test for the shared grants: tests run in parallel.
    #[test]
    fn a_grant_ends_with_what_it_was_for_or_with_its_page() {
        let now = || *grants();
        let call = capture_begin("call".to_owned(), false).unwrap();
        let scan = capture_begin("scan".to_owned(), false).unwrap();
        assert!(now().call.is_some() && now().scan.is_some());
        // A call replaced by a newer one: the older one's end ends nothing.
        let newer = capture_begin("call".to_owned(), true).unwrap();
        capture_end(call);
        assert_eq!(now().call, Some((newer, true)));
        capture_end(scan);
        assert!(now().scan.is_none());
        // A page that starts to load ends every grant of the one before.
        capture_begin("scan".to_owned(), false).unwrap();
        page_started();
        assert!(now().call.is_none() && now().scan.is_none());
        assert!(capture_begin("other".to_owned(), false).is_err());
    }
}
