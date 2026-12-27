//! The webview's requests for the microphone, the camera and the screen.
//!
//! They are given without a prompt, but only to the app's own page and only
//! while what captures is there. The web client takes an entry for each call
//! frame and each QR scanner (`capture_begin`) before it loads, and gives it
//! back when it goes (`capture_end`). Entries are kept per webview, and per
//! page: when the webview starts to load a page (a reload, a navigation, the
//! page that comes after a lost renderer) the entries of the page before are
//! gone, and an entry given back by an older page ends nothing of the newer
//! one. A request is decided when it comes, from the live entries of its
//! webview's page: a call's entry covers the microphone, the camera and the
//! screen, on the desktop while calls are not disabled; a scanner's covers the
//! camera alone. Every other request of these kinds is refused, and so is any
//! from a page of another origin. Camera off and mute change nothing here.
//!
//! On Android a request the app allows still needs Android's own permission,
//! which the webview may ask the user for; the answer may come after what
//! asked has gone. The activity (`scripts/prepare-android.mjs`) asks the app
//! when the request comes (`CaptureGate.ask`), which notes the live entries
//! that cover it under a token kept for that request alone, and asks again
//! right before the request is granted (`CaptureGate.live`): it is granted
//! only if one of those same entries, in the same page, still covers each
//! capture. A newer call or scanner does not authorize an older request, and
//! a request the webview canceled is never granted.
//!
//! On Windows the decisions are never stored in the WebView2 profile, those
//! an earlier build stored for the app's origin are cleared at start (and
//! nothing is given before that is done), a request of a frame of another
//! origin is refused, and a screen capture is canceled unless a frame of
//! the app's origin starts it while a call's entry is live
//! (`webview2_capture`).
//!
//! On macOS WKWebView puts no screen capture to Tauri's handler: the shell
//! keeps it to a call's frame itself (`wkwebview_capture`), and says when it
//! takes a call's entry whether the frame may capture the screen.
//!
//! Elsewhere neither Tauri nor the webviews' handlers tell which frame of the
//! page asks, so a request the page makes itself while a call's entry is live is
//! given too; the call's frame is of the page's own origin. For the same
//! reason the entries are taken by the app's own page, which these commands
//! trust: any frame of the app's origin, the call's among them, could call
//! them.

use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
};

use tauri::webview::{PermissionKind, PermissionResponse};

/// What an entry is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Call,
    Scan,
}

/// What a page asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Capture {
    Microphone,
    Camera,
    Screen,
}

impl Kind {
    fn covers(self, capture: Capture, calls_disabled: bool) -> bool {
        match self {
            Kind::Call => !calls_disabled,
            Kind::Scan => capture == Capture::Camera,
        }
    }
}

/// What captures on one webview's page now.
#[derive(Default)]
struct Page {
    /// Counts the pages the webview started to load.
    generation: u64,
    entries: Vec<(u64, Kind)>,
}

impl Page {
    fn covering(&self, capture: Capture, calls_disabled: bool) -> impl Iterator<Item = u64> + '_ {
        self.entries
            .iter()
            .filter(move |(_, kind)| kind.covers(capture, calls_disabled))
            .map(|(id, _)| *id)
    }
}

/// An Android request between the app's two answers: the page it came
/// under, and the entries that covered it then.
struct Token {
    label: String,
    generation: u64,
    entries: Vec<u64>,
}

#[derive(Default)]
struct Grants {
    /// The last entry or token made.
    last: u64,
    pages: HashMap<String, Page>,
    tokens: HashMap<u64, Token>,
}

impl Grants {
    fn next(&mut self) -> u64 {
        self.last += 1;
        self.last
    }

    fn page_started(&mut self, label: &str) {
        let page = self.pages.entry(label.to_owned()).or_default();
        page.generation += 1;
        page.entries.clear();
        self.tokens.retain(|_, token| token.label != label);
    }

    fn begin(&mut self, label: &str, kind: Kind) -> u64 {
        let id = self.next();
        self.pages
            .entry(label.to_owned())
            .or_default()
            .entries
            .push((id, kind));
        id
    }

    fn end(&mut self, label: &str, id: u64) {
        if let Some(page) = self.pages.get_mut(label) {
            page.entries.retain(|(entry, _)| *entry != id);
        }
    }

    /// What a request of a webview's page gets now.
    fn decide(
        &self,
        label: &str,
        capture: Capture,
        app_page: bool,
        calls_disabled: bool,
    ) -> PermissionResponse {
        let covered = app_page
            && self
                .pages
                .get(label)
                .is_some_and(|page| page.covering(capture, calls_disabled).next().is_some());
        if covered {
            PermissionResponse::Allow
        } else {
            PermissionResponse::Deny
        }
    }

    /// Notes an Android request as it comes: a token for it when every
    /// capture it asks for is covered now, none (`0`) otherwise.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    fn ask(&mut self, label: &str, captures: &[Capture], app_page: bool) -> u64 {
        let Some(page) = self.pages.get(label) else {
            return 0;
        };
        if !app_page
            || captures.is_empty()
            || captures
                .iter()
                .any(|&capture| page.covering(capture, false).next().is_none())
        {
            return 0;
        }
        let token = Token {
            label: label.to_owned(),
            generation: page.generation,
            entries: captures
                .iter()
                .flat_map(|&capture| page.covering(capture, false))
                .collect(),
        };
        let id = self.next();
        self.tokens.insert(id, token);
        id
    }

    /// Whether an Android request about to be granted is still covered by
    /// the entries that covered it when it came, in the same page. Once
    /// asked, the token is gone.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    fn still_live(&mut self, token: u64, captures: &[Capture]) -> bool {
        let Some(token) = self.tokens.remove(&token) else {
            return false;
        };
        let Some(page) = self.pages.get(&token.label) else {
            return false;
        };
        page.generation == token.generation
            && captures.iter().all(|&capture| {
                page.covering(capture, false)
                    .any(|entry| token.entries.contains(&entry))
            })
    }

    /// An Android request the webview canceled.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    fn forget(&mut self, token: u64) {
        self.tokens.remove(&token);
    }
}

static GRANTS: LazyLock<Mutex<Grants>> = LazyLock::new(Mutex::default);

fn grants() -> std::sync::MutexGuard<'static, Grants> {
    GRANTS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The page the webview last started to load, on Android, and its webview's
/// label. A request comes on Android's main thread, where asking the webview
/// for its address waits for that same thread and times out.
#[cfg(mobile)]
static PAGE: Mutex<Option<(String, tauri::Url, tauri::Url)>> = Mutex::new(None);

/// A webview starts to load a page: whatever the page before had open, it
/// captures no more.
pub fn page_started(label: &str) {
    grants().page_started(label);
    tell_calls(label);
}

/// Tells what keeps the app running off the screen whether a call is on (iOS).
fn tell_calls(label: &str) {
    #[cfg(target_os = "ios")]
    dirac_host_tauri::ios::in_call(has_call(label));
    #[cfg(not(target_os = "ios"))]
    let _ = label;
}

/// Notes the page a webview loads, for the requests it makes (Android),
/// and ends the entries of the page before when a load starts.
#[cfg(mobile)]
pub fn page_loaded<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
    payload: &tauri::webview::PageLoadPayload<'_>,
) {
    if payload.event() == tauri::webview::PageLoadEvent::Started {
        page_started(webview.label());
    }
    if let Ok(mut page) = PAGE.lock() {
        *page = Some((
            webview.label().to_owned(),
            payload.url().clone(),
            app_origin(webview),
        ));
    }
}

/// The address of the page the webview shows.
fn page_url<R: tauri::Runtime>(webview: &tauri::Webview<R>) -> Option<tauri::Url> {
    #[cfg(mobile)]
    {
        let _ = webview;
        PAGE.lock().ok()?.as_ref().map(|(_, url, _)| url.clone())
    }
    #[cfg(not(mobile))]
    {
        webview.url().ok()
    }
}

/// An entry the shell took, and what it means for the screen.
#[derive(serde::Serialize)]
pub struct Entry {
    /// Its number, for `capture_end`.
    grant: u64,
    /// For a call: whether the shell lets its frame capture the screen, where
    /// the shell decides that (macOS: `wkwebview_capture`; never on iOS, which
    /// lets an app capture only itself); left out where the webview's engine
    /// alone decides.
    #[serde(skip_serializing_if = "Option::is_none")]
    screen: Option<bool>,
}

/// Takes an entry for what starts to capture on the calling webview's page:
/// `call` or `scan`. Answers once it is kept, and once what lets the call's
/// frame capture the screen is in place, with its number for `capture_end`.
#[tauri::command]
pub async fn capture_begin<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    purpose: String,
) -> Result<Entry, String> {
    let kind = match purpose.as_str() {
        "call" => Kind::Call,
        "scan" => Kind::Scan,
        _ => return Err(format!("nothing captures for {purpose}")),
    };
    let grant = grants().begin(webview.label(), kind);
    tell_calls(webview.label());
    #[cfg(target_os = "macos")]
    let screen = match kind {
        Kind::Call => Some(crate::desktop::call_frame_loading(&webview, grant).await),
        Kind::Scan => None,
    };
    #[cfg(target_os = "ios")]
    let screen = (kind == Kind::Call).then_some(false);
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    let screen = None;
    Ok(Entry { grant, screen })
}

/// The call frame the entry `grant` was taken for has loaded: documents the
/// page makes from now on are not the call's (macOS: they get no
/// `getDisplayMedia`, see `wkwebview_capture`). Elsewhere nothing changes.
#[tauri::command]
pub fn capture_loaded<R: tauri::Runtime>(webview: tauri::Webview<R>, grant: u64) {
    #[cfg(target_os = "macos")]
    crate::desktop::call_frame_settled(&webview, grant);
    #[cfg(not(target_os = "macos"))]
    let _ = (webview, grant);
}

/// Gives an entry back: what it was for has gone. One that ended with its
/// page is gone already.
#[tauri::command]
pub fn capture_end<R: tauri::Runtime>(webview: tauri::Webview<R>, grant: u64) {
    grants().end(webview.label(), grant);
    tell_calls(webview.label());
    #[cfg(target_os = "macos")]
    crate::desktop::call_frame_settled(&webview, grant);
}

/// Whether a call's entry is live on the webview's page.
#[cfg_attr(not(any(target_os = "macos", target_os = "ios")), allow(dead_code))]
pub fn has_call(label: &str) -> bool {
    grants()
        .pages
        .get(label)
        .is_some_and(|page| page.entries.iter().any(|(_, kind)| *kind == Kind::Call))
}

/// The one origin of the app's own page: in a debug Android build the
/// address its window is set to open (the dev server, see `lib.rs`), while
/// Tauri runs a dev server that server's, and otherwise Tauri's own,
/// `http://tauri.localhost` on Windows and Android (`https` when the window
/// is set to use it) and `tauri://localhost` elsewhere.
fn own_origin(
    configured: Option<&tauri::Url>,
    dev: Option<&tauri::Url>,
    https: bool,
) -> tauri::Url {
    #[cfg(all(debug_assertions, mobile))]
    if let Some(url) = configured {
        return url.clone();
    }
    #[cfg(not(all(debug_assertions, mobile)))]
    let _ = configured;
    if let Some(dev) = dev.filter(|_| tauri::is_dev()) {
        return dev.clone();
    }
    let own = if cfg!(any(windows, target_os = "android")) {
        if https {
            "https://tauri.localhost/"
        } else {
            "http://tauri.localhost/"
        }
    } else {
        "tauri://localhost/"
    };
    own.parse().expect("Tauri's own address")
}

/// Whether two addresses are of one origin: scheme, host and port. (An
/// address of the `tauri` scheme has none `Url::origin` compares.)
fn same_origin(a: &tauri::Url, b: &tauri::Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

/// The app's own origin in `webview`, as its window is set up.
pub fn app_origin<R: tauri::Runtime>(webview: &tauri::Webview<R>) -> tauri::Url {
    use tauri::Manager;
    let config = webview.config();
    let window = config
        .app
        .windows
        .iter()
        .find(|window| window.label == webview.label());
    let configured = window.and_then(|window| match &window.url {
        tauri::WebviewUrl::External(url) => Some(url),
        _ => None,
    });
    own_origin(
        configured,
        config.build.dev_url.as_ref(),
        window.is_some_and(|window| window.use_https_scheme),
    )
}

/// Whether `address` (an address or an origin) is of the app's own origin
/// in `webview`.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn is_app_address<R: tauri::Runtime>(webview: &tauri::Webview<R>, address: &str) -> bool {
    address
        .parse::<tauri::Url>()
        .is_ok_and(|url| same_origin(&url, &app_origin(webview)))
}

/// Whether the webview shows the app's own page.
fn is_app_page<R: tauri::Runtime>(webview: &tauri::Webview<R>) -> bool {
    page_url(webview).is_some_and(|url| same_origin(&url, &app_origin(webview)))
}

/// Set when the shell could not set up what keeps capture to the app's
/// rules (Windows, see `webview2_capture`): every capture is refused.
static UNAVAILABLE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Refuses every capture from now on.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn make_unavailable() {
    UNAVAILABLE.store(true, std::sync::atomic::Ordering::SeqCst);
}

fn capture_of(kind: PermissionKind) -> Option<Capture> {
    match kind {
        PermissionKind::Microphone => Some(Capture::Microphone),
        PermissionKind::Camera => Some(Capture::Camera),
        PermissionKind::DisplayCapture => Some(Capture::Screen),
        _ => None,
    }
}

/// Answers a request of a desktop webview.
#[cfg_attr(mobile, allow(dead_code))]
pub fn answer<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
    kind: PermissionKind,
    calls_disabled: bool,
) -> PermissionResponse {
    let Some(capture) = capture_of(kind) else {
        return PermissionResponse::Default;
    };
    if UNAVAILABLE.load(std::sync::atomic::Ordering::SeqCst) {
        return PermissionResponse::Deny;
    }
    grants().decide(
        webview.label(),
        capture,
        is_app_page(webview),
        calls_disabled,
    )
}

/// The handler on Android, where calls cannot be disabled: Wry's first
/// answer to a request (`CaptureGate` answers the last).
#[cfg(mobile)]
pub fn on_mobile<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    kind: PermissionKind,
) -> PermissionResponse {
    let Some(capture) = capture_of(kind) else {
        return PermissionResponse::Default;
    };
    let app_page = is_app_page(&webview);
    grants().decide(webview.label(), capture, app_page, false)
}

/// The activity's `chat.dirac.capture.CaptureGate`: the app's answers to an
/// Android capture request when it comes and right before it is granted.
#[cfg(target_os = "android")]
mod gate {
    use jni::{
        objects::{JClass, JObjectArray, JString},
        sys::{jboolean, jlong},
        JNIEnv,
    };

    use super::{grants, same_origin, Capture, PAGE};

    /// The captures among a request's resources; `None` for a request that
    /// asks for none, which is not the gate's.
    fn captures(env: &mut JNIEnv, resources: &JObjectArray) -> Option<Vec<Capture>> {
        let count = env.get_array_length(resources).ok()?;
        let mut captures = Vec::new();
        for index in 0..count {
            let resource = env.get_object_array_element(resources, index).ok()?;
            let resource: String = env.get_string(&JString::from(resource)).ok()?.into();
            match resource.as_str() {
                "android.webkit.resource.AUDIO_CAPTURE" => captures.push(Capture::Microphone),
                "android.webkit.resource.VIDEO_CAPTURE" => captures.push(Capture::Camera),
                _ => {}
            }
        }
        Some(captures)
    }

    /// The webview's label, if the request comes from its app page's origin.
    fn app_label(env: &mut JNIEnv, origin: &JString) -> Option<String> {
        let origin: String = env.get_string(origin).ok()?.into();
        let origin: tauri::Url = origin.parse().ok()?;
        let (label, page, app) = PAGE.lock().ok()?.clone()?;
        (same_origin(&page, &app) && same_origin(&origin, &app)).then_some(label)
    }

    /// A request comes: a token for it (never 0) when what it asks for is
    /// covered now, 0 when it is refused.
    #[no_mangle]
    pub extern "system" fn Java_chat_dirac_capture_CaptureGate_ask<'local>(
        mut env: JNIEnv<'local>,
        _: JClass<'local>,
        origin: JString<'local>,
        resources: JObjectArray<'local>,
    ) -> jlong {
        let Some(captures) = captures(&mut env, &resources) else {
            return 0;
        };
        let Some(label) = app_label(&mut env, &origin) else {
            return 0;
        };
        grants().ask(&label, &captures, true) as jlong
    }

    /// A request is about to be granted `resources`: whether the entries
    /// that covered it when it came still do.
    #[no_mangle]
    pub extern "system" fn Java_chat_dirac_capture_CaptureGate_live<'local>(
        mut env: JNIEnv<'local>,
        _: JClass<'local>,
        token: jlong,
        resources: JObjectArray<'local>,
    ) -> jboolean {
        let Some(captures) = captures(&mut env, &resources) else {
            grants().forget(token as u64);
            return 0;
        };
        u8::from(grants().still_live(token as u64, &captures))
    }

    /// The webview canceled a request, or it was denied.
    #[no_mangle]
    pub extern "system" fn Java_chat_dirac_capture_CaptureGate_forget<'local>(
        _: JNIEnv<'local>,
        _: JClass<'local>,
        token: jlong,
    ) {
        grants().forget(token as u64);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Capture::*;

    fn allowed(response: PermissionResponse) -> bool {
        matches!(response, PermissionResponse::Allow)
    }

    #[test]
    fn capture_is_given_to_the_app_only_for_what_is_open_in_its_webview() {
        let mut grants = Grants::default();
        for capture in [Microphone, Camera, Screen] {
            assert!(!allowed(grants.decide("main", capture, true, false)));
        }
        let call = grants.begin("main", Kind::Call);
        for capture in [Microphone, Camera, Screen] {
            assert!(allowed(grants.decide("main", capture, true, false)));
            // Calls disabled, another origin, another webview: refused.
            assert!(!allowed(grants.decide("main", capture, true, true)));
            assert!(!allowed(grants.decide("main", capture, false, false)));
            assert!(!allowed(grants.decide("other", capture, true, false)));
        }
        grants.end("main", call);
        assert!(!allowed(grants.decide("main", Microphone, true, false)));
        // The QR scanner gets the camera alone.
        grants.begin("main", Kind::Scan);
        assert!(allowed(grants.decide("main", Camera, true, false)));
        assert!(allowed(grants.decide("main", Camera, true, true)));
        assert!(!allowed(grants.decide("main", Microphone, true, false)));
        assert!(!allowed(grants.decide("main", Screen, true, false)));
    }

    #[test]
    fn an_entry_ends_with_its_frame_or_with_its_page_and_never_ends_another() {
        let mut grants = Grants::default();
        let first = grants.begin("main", Kind::Call);
        let second = grants.begin("main", Kind::Call);
        // One frame going leaves the other's entry.
        grants.end("main", first);
        assert!(allowed(grants.decide("main", Microphone, true, false)));
        grants.end("main", second);
        assert!(!allowed(grants.decide("main", Microphone, true, false)));
        // A page that starts to load ends every entry of the one before, and
        // an older page's number ends nothing of the newer one's.
        let old = grants.begin("main", Kind::Call);
        grants.begin("second", Kind::Call);
        grants.page_started("main");
        assert!(!allowed(grants.decide("main", Microphone, true, false)));
        assert!(allowed(grants.decide("second", Microphone, true, false)));
        let new = grants.begin("main", Kind::Call);
        grants.end("main", old);
        assert!(allowed(grants.decide("main", Microphone, true, false)));
        grants.end("second", new);
        assert!(allowed(grants.decide("main", Microphone, true, false)));
    }

    #[test]
    fn an_android_request_is_granted_only_under_the_entries_it_came_under() {
        let mut grants = Grants::default();
        // Nothing open, or another origin: no token, so nothing to grant.
        assert_eq!(grants.ask("main", &[Microphone], true), 0);
        let call = grants.begin("main", Kind::Call);
        assert_eq!(grants.ask("main", &[Microphone], false), 0);
        // Asked and granted under the same call: once.
        let token = grants.ask("main", &[Microphone, Camera], true);
        assert_ne!(token, 0);
        assert!(grants.still_live(token, &[Microphone, Camera]));
        assert!(!grants.still_live(token, &[Microphone, Camera]), "once");
        // The call ended during Android's prompt and another started: the
        // newer call does not authorize the older call's request.
        let token = grants.ask("main", &[Microphone], true);
        grants.end("main", call);
        let newer = grants.begin("main", Kind::Call);
        assert!(!grants.still_live(token, &[Microphone]));
        // Two requests in flight: each keeps to its own entries.
        let early = grants.ask("main", &[Microphone], true);
        grants.end("main", newer);
        grants.begin("main", Kind::Call);
        let late = grants.ask("main", &[Microphone], true);
        assert!(grants.still_live(late, &[Microphone]));
        assert!(!grants.still_live(early, &[Microphone]));
        // The scanner's camera request, answered after the scanner closed
        // and a call started: refused.
        let mut grants = Grants::default();
        let scan = grants.begin("main", Kind::Scan);
        assert_eq!(
            grants.ask("main", &[Microphone], true),
            0,
            "the camera alone"
        );
        let token = grants.ask("main", &[Camera], true);
        grants.end("main", scan);
        grants.begin("main", Kind::Call);
        assert!(!grants.still_live(token, &[Camera]));
        // A reload while the prompt shows ends the request's page.
        let token = grants.ask("main", &[Camera], true);
        grants.page_started("main");
        grants.begin("main", Kind::Call);
        assert!(!grants.still_live(token, &[Camera]));
        // A canceled request is never granted.
        let token = grants.ask("main", &[Camera], true);
        grants.forget(token);
        assert!(!grants.still_live(token, &[Camera]));
        // Granted fewer than asked: what is granted must be covered.
        let token = grants.ask("main", &[Camera], true);
        assert!(grants.still_live(token, &[]));
    }

    #[test]
    fn the_app_page_is_of_one_origin() {
        let url = |text: &str| text.parse::<tauri::Url>().unwrap();
        let own = own_origin(None, None, false);
        if cfg!(windows) {
            assert!(same_origin(&url("http://tauri.localhost/x"), &own));
            // WebView2 names an origin without a path.
            assert!(same_origin(&url("http://tauri.localhost"), &own));
            assert!(!same_origin(&url("https://tauri.localhost/"), &own));
            assert!(!same_origin(&url("http://tauri.localhost:8080/"), &own));
            assert!(same_origin(
                &url("https://tauri.localhost/"),
                &own_origin(None, None, true)
            ));
        } else {
            assert!(same_origin(&url("tauri://localhost/x"), &own));
            assert!(!same_origin(&url("tauri://localhost.example.org/"), &own));
        }
        assert!(!same_origin(
            &url("https://tauri.localhost.example.org"),
            &own
        ));
        assert!(!same_origin(&url("https://example.org/"), &own));
        // A dev server only while Tauri runs one, and then only it.
        let dev = url("http://localhost:8080/");
        let with_dev = own_origin(None, Some(&dev), false);
        assert_eq!(same_origin(&dev, &with_dev), tauri::is_dev());
        assert!(!same_origin(&url("http://localhost:9080/"), &with_dev));
        assert!(!same_origin(&url("http://127.0.0.1:8080/"), &with_dev));
        // A window set to open an address of its own: a debug Android build.
        let configured = url("http://localhost:9080/");
        assert_eq!(
            same_origin(&configured, &own_origin(Some(&configured), None, false)),
            cfg!(all(debug_assertions, mobile))
        );
    }
}
