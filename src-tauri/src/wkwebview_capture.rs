//! WKWebView's side of screen capture (macOS; see `media_permission`).
//!
//! Wry puts the microphone and the camera to the app, but has no say over
//! screen capture, so the shell keeps it to a call itself, with two of
//! WebKit's private parts:
//!
//! - `WKPreferences`' `_setScreenCaptureEnabled:` decides whether a document
//!   gets `getDisplayMedia` at all; WebKit reads it when the document's
//!   `navigator.mediaDevices` is first made. It is off in every window, and
//!   on in the main window only from the moment a call takes its entry until
//!   its frame has loaded (`capture_loaded`), so that the call's frame is the
//!   one document of the app that has it. The main page's own
//!   `navigator.mediaDevices` is made when it loads, while it is off.
//! - The UI delegate's `_webView:requestDisplayCapturePermissionForOrigin:
//!   initiatedByFrame:withSystemAudio:decisionHandler:`, which WebKit asks
//!   about every request when the delegate says it answers it. The shell adds
//!   it to Wry's delegate class: it refuses, and says it answers, whenever no
//!   call's entry is live. While one is, it says it does not, and WebKit
//!   shows the system's picker as it would with no delegate, which offers a
//!   screen or a window.
//!
//! Every other window (single sign-on, a homeserver's step) has the
//! preference off, read back, before it loads anything, and its delegate
//! refuses display capture always, call or no call.
//!
//! Both parts are private, so the gate is installed only where they were
//! seen to work: a WebKit at least as new as [`OLDEST_WEBKIT`], with the
//! preference read back as set. Elsewhere nothing is turned on: screen
//! capture stays off, and the web client offers no screen sharing.

use std::{
    ffi::{c_char, c_void, CStr},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Mutex,
    },
};

use block2::Block;
use objc2::{
    ffi, msg_send,
    runtime::{AnyClass, AnyObject, Bool, Imp, NSObject, Sel},
    sel, ClassType, Encode,
};

/// The delegate's answer to a display request: refused.
const DENY: isize = 0;
/// The delegate's answer to a display request: the system's picker, for a
/// screen.
const SCREEN_PROMPT: isize = 1;

/// Whether both of WebKit's parts are there and the delegate answers.
static INSTALLED: AtomicBool = AtomicBool::new(false);
/// Whether a call's entry is live in the main window, with calls not
/// disabled: WebKit's picker may show.
static OPEN: AtomicBool = AtomicBool::new(false);
/// The main window's `WKWebView`.
static MAIN_VIEW: AtomicUsize = AtomicUsize::new(0);
/// The main window's UI delegate: the only one that ever lets WebKit show its
/// picker. Every other window's refuses display capture always.
static MAIN_DELEGATE: AtomicUsize = AtomicUsize::new(0);

/// The oldest WebKit (its bundle version's first number) on which the shell
/// has seen both parts work: the preference taking effect on a live web view,
/// and WebKit asking the delegate about each display request (macOS 26.6.2,
/// WebKit 21624.5.1.11.3). Older engines take other paths (Safari 17's WebKit
/// refuses a display request when the delegate says it does not decide it),
/// so there the gate is not installed and screen sharing is not offered.
pub const OLDEST_WEBKIT: u32 = 21624;

/// Where a display request comes from, as the delegate is told.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    /// The call's frame: a frame of the app's origin that shows Element
    /// Call, in the main window.
    CallFrame,
    /// The main window's page itself.
    AppPage,
    /// Another frame of the app's origin, in the main window.
    AppFrame,
    /// A frame of another origin, in the main window.
    OtherOrigin,
    /// Another window.
    OtherWindow,
}

impl Source {
    pub fn name(self) -> &'static str {
        match self {
            Source::CallFrame => "the call frame",
            Source::AppPage => "the app's page",
            Source::AppFrame => "another frame of the app",
            Source::OtherOrigin => "a frame of another origin",
            Source::OtherWindow => "another window",
        }
    }
}

/// What the shell does with what the delegate sees (the probe of a test
/// build listens; nothing else does).
type Observer = fn(&str);
static OBSERVER: Mutex<Option<Observer>> = Mutex::new(None);

pub fn observe(observer: Observer) {
    *OBSERVER.lock().unwrap_or_else(|p| p.into_inner()) = Some(observer);
}

fn tell(what: &str) {
    let observer = *OBSERVER.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(observer) = observer {
        observer(what);
    }
}

/// The path Element Call's page is served from, in the app's origin.
const CALL_PATH: &str = "/public/element-call/index.html";

/// Where a request comes from: `main_view` and `view` are the main window's
/// web view and the asking one.
pub fn source(same_view: bool, main_frame: bool, app_origin: bool, path: &str) -> Source {
    if !same_view {
        Source::OtherWindow
    } else if !app_origin {
        Source::OtherOrigin
    } else if main_frame {
        Source::AppPage
    } else if path == CALL_PATH {
        Source::CallFrame
    } else {
        Source::AppFrame
    }
}

/// What the delegate answers about a request from `source` while the gate
/// is `open`. While it is open WebKit does not ask the delegate (it shows its
/// picker); should it ask anyway, only the call's frame gets one.
pub fn decision(source: Source, open: bool) -> isize {
    if open && source == Source::CallFrame {
        SCREEN_PROMPT
    } else {
        DENY
    }
}

fn selector() -> Sel {
    sel!(_webView:requestDisplayCapturePermissionForOrigin:initiatedByFrame:withSystemAudio:decisionHandler:)
}

/// A string of an `NSString`, empty when there is none.
///
/// # Safety
///
/// `string` is null or an `NSString`.
unsafe fn text(string: *mut AnyObject) -> String {
    let Some(string) = (unsafe { string.as_ref() }) else {
        return String::new();
    };
    let utf8: *const c_char = unsafe { msg_send![string, UTF8String] };
    if utf8.is_null() {
        return String::new();
    }
    unsafe { CStr::from_ptr(utf8) }
        .to_string_lossy()
        .into_owned()
}

/// `respondsToSelector:` of Wry's UI delegate: the display request is
/// answered by the delegate only while the gate is closed.
unsafe extern "C-unwind" fn responds(this: &AnyObject, _cmd: Sel, asked: Sel) -> Bool {
    if asked == selector() {
        let main = this as *const AnyObject as usize == MAIN_DELEGATE.load(Ordering::SeqCst);
        let answers = !(main && OPEN.load(Ordering::SeqCst));
        tell(match (main, answers) {
            (false, _) => "WebKit asked whether another window's delegate decides: yes (always)",
            (true, true) => "WebKit asked whether the delegate decides: yes (no call)",
            (true, false) => {
                "WebKit asked whether the delegate decides: no (a call is live: WebKit's picker)"
            }
        });
        return Bool::new(answers);
    }
    unsafe { msg_send![super(this, NSObject::class()), respondsToSelector: asked] }
}

/// The display request, when the delegate answers it.
unsafe extern "C-unwind" fn display_request(
    _this: &AnyObject,
    _cmd: Sel,
    view: *mut AnyObject,
    _origin: *mut AnyObject,
    frame: *mut AnyObject,
    _audio: Bool,
    handler: &Block<dyn Fn(isize)>,
) {
    let found = unsafe { frame.as_ref() }.map(|frame| {
        let main_frame: Bool = unsafe { msg_send![frame, isMainFrame] };
        let origin: *mut AnyObject = unsafe { msg_send![frame, securityOrigin] };
        let (protocol, host) = match unsafe { origin.as_ref() } {
            Some(origin) => unsafe {
                (
                    text(msg_send![origin, protocol]),
                    text(msg_send![origin, host]),
                )
            },
            None => (String::new(), String::new()),
        };
        let request: *mut AnyObject = unsafe { msg_send![frame, request] };
        let path = match unsafe { request.as_ref() } {
            Some(request) => {
                let url: *mut AnyObject = unsafe { msg_send![request, URL] };
                match unsafe { url.as_ref() } {
                    Some(url) => unsafe { text(msg_send![url, path]) },
                    None => String::new(),
                }
            }
            None => String::new(),
        };
        source(
            view as usize == MAIN_VIEW.load(Ordering::SeqCst),
            main_frame.as_bool(),
            protocol == "tauri" && host == "localhost",
            &path,
        )
    });
    let source = found.unwrap_or(Source::OtherWindow);
    let open = OPEN.load(Ordering::SeqCst);
    let answer = decision(source, open);
    tell(&format!(
        "display request from {}: {}",
        source.name(),
        if answer == DENY {
            "refused"
        } else {
            "the system picker"
        }
    ));
    handler.call((answer,));
}

/// The preferences of a `WKWebView`.
///
/// # Safety
///
/// `view` is a live `WKWebView`, and this runs on the main thread.
unsafe fn preferences(view: *mut c_void) -> Result<&'static AnyObject, &'static str> {
    let view = unsafe { (view as *mut AnyObject).as_ref() }.ok_or("no web view")?;
    let configuration: *mut AnyObject = unsafe { msg_send![view, configuration] };
    let configuration = unsafe { configuration.as_ref() }.ok_or("no configuration")?;
    let preferences: *mut AnyObject = unsafe { msg_send![configuration, preferences] };
    unsafe { preferences.as_ref() }.ok_or("no preferences")
}

/// Whether this WebKit has the preference.
pub fn has_preference(preferences: &AnyObject) -> bool {
    let known: Bool =
        unsafe { msg_send![preferences, respondsToSelector: sel!(_setScreenCaptureEnabled:)] };
    known.as_bool()
}

/// Gives the documents the web view in `view` makes from now on
/// `getDisplayMedia`, or not.
///
/// # Safety
///
/// `view` is a live `WKWebView`, and this runs on the main thread.
pub unsafe fn set_screen_capture(view: *mut c_void, on: bool) -> Result<(), &'static str> {
    let preferences = unsafe { preferences(view) }?;
    if !has_preference(preferences) {
        return Err("this WebKit cannot turn screen capture off");
    }
    let () = unsafe { msg_send![preferences, _setScreenCaptureEnabled: Bool::new(on)] };
    let readable: Bool =
        unsafe { msg_send![preferences, respondsToSelector: sel!(_screenCaptureEnabled)] };
    if !readable.as_bool() {
        return Err("this WebKit cannot say whether screen capture is off");
    }
    let now: Bool = unsafe { msg_send![preferences, _screenCaptureEnabled] };
    if now.as_bool() != on {
        return Err("this WebKit did not take the screen capture setting");
    }
    if view as usize == MAIN_VIEW.load(Ordering::SeqCst) {
        tell(if on {
            "main window: new documents get getDisplayMedia"
        } else {
            "main window: new documents get no getDisplayMedia"
        });
    }
    Ok(())
}

/// Turns screen capture off in the WKWebView `view` points to, or says why
/// it could not.
///
/// # Safety
///
/// `view` is a live `WKWebView`, and this runs on the main thread.
pub unsafe fn screen_capture_off(view: *mut c_void) -> Result<(), &'static str> {
    unsafe { set_screen_capture(view, false) }
}

/// Sets up the gate on the main window's web view: screen capture off, and
/// the delegate's two methods on Wry's delegate class. Says why it could not;
/// the gate then stays closed for good and screen sharing is not offered.
///
/// # Safety
///
/// `view` is the main window's live `WKWebView`, and this runs on the main
/// thread.
pub unsafe fn install(view: *mut c_void) -> Result<(), &'static str> {
    let installed = unsafe { add_methods(view) };
    match installed {
        Ok(()) => tell("gate installed: WebKit has the preference, the delegate answers"),
        Err(why) => tell(&format!("no gate: {why}")),
    }
    installed
}

/// What `install` does.
///
/// # Safety
///
/// As `install`.
unsafe fn add_methods(view: *mut c_void) -> Result<(), &'static str> {
    unsafe { screen_capture_off(view) }?;
    if !webkit_version()
        .as_deref()
        .and_then(webkit_build)
        .is_some_and(|build| build >= OLDEST_WEBKIT)
    {
        return Err("this WebKit is older than the one screen sharing was shown to work on");
    }
    let object = unsafe { (view as *mut AnyObject).as_ref() }.ok_or("no web view")?;
    let delegate: *mut AnyObject = unsafe { msg_send![object, UIDelegate] };
    if delegate.is_null() {
        return Err("the web view has no UI delegate");
    }
    let class = unsafe { ffi::object_getClass(delegate) } as *mut AnyClass;
    if class.is_null() {
        return Err("the UI delegate has no class");
    }
    // The method types with this target's BOOL (a C bool on Apple silicon, a
    // signed char on Intel).
    let request_types = std::ffi::CString::new(format!("v@:@@@{}@?", Bool::ENCODING))
        .map_err(|_| "no method types")?;
    let responds_types =
        std::ffi::CString::new(format!("{}@::", Bool::ENCODING)).map_err(|_| "no method types")?;
    // class_addMethod refuses a method the class has itself: the delegate
    // must not have had either, or they are not the shell's.
    let request = unsafe {
        ffi::class_addMethod(
            class,
            selector(),
            std::mem::transmute::<
                unsafe extern "C-unwind" fn(
                    &AnyObject,
                    Sel,
                    *mut AnyObject,
                    *mut AnyObject,
                    *mut AnyObject,
                    Bool,
                    &Block<dyn Fn(isize)>,
                ),
                Imp,
            >(display_request),
            request_types.as_ptr(),
        )
    };
    if !request.as_bool() {
        return Err("the UI delegate already decides display requests");
    }
    let answers = unsafe {
        ffi::class_addMethod(
            class,
            sel!(respondsToSelector:),
            std::mem::transmute::<unsafe extern "C-unwind" fn(&AnyObject, Sel, Sel) -> Bool, Imp>(
                responds,
            ),
            responds_types.as_ptr(),
        )
    };
    if !answers.as_bool() {
        // The display method alone would refuse even during a call.
        return Err("the UI delegate already answers respondsToSelector:");
    }
    MAIN_VIEW.store(view as usize, Ordering::SeqCst);
    MAIN_DELEGATE.store(delegate as usize, Ordering::SeqCst);
    INSTALLED.store(true, Ordering::SeqCst);
    Ok(())
}

/// WebKit's bundle version (`CFBundleVersion`), as `21624.5.1.11.3`.
pub fn webkit_version() -> Option<String> {
    use objc2::class;
    // SAFETY: NSBundle and NSString calls on objects that exist or are nil.
    unsafe {
        let make = |text: &CStr| -> *mut AnyObject {
            msg_send![class!(NSString), stringWithUTF8String: text.as_ptr()]
        };
        let bundle: *mut AnyObject =
            msg_send![class!(NSBundle), bundleWithIdentifier: make(c"com.apple.WebKit")];
        let bundle = bundle.as_ref()?;
        let value: *mut AnyObject =
            msg_send![bundle, objectForInfoDictionaryKey: make(c"CFBundleVersion")];
        let version = text(value);
        (!version.is_empty()).then_some(version)
    }
}

/// The first number of a WebKit bundle version.
pub fn webkit_build(version: &str) -> Option<u32> {
    version.split('.').next()?.parse().ok()
}

/// Sets up a window that shows other sites' pages (single sign-on, a
/// homeserver's step): no `getDisplayMedia` for any document it makes, read
/// back from WebKit. Its UI delegate, where the gate is installed, refuses
/// display capture always (`responds`). Run before the window loads anything.
///
/// # Safety
///
/// `view` is a live `WKWebView`, and this runs on the main thread.
pub unsafe fn restrict_other_window(view: *mut c_void) -> Result<(), &'static str> {
    unsafe { screen_capture_off(view) }?;
    tell("another window: no getDisplayMedia, its delegate refuses always");
    Ok(())
}

/// Whether the gate could be set up.
pub fn installed() -> bool {
    INSTALLED.load(Ordering::SeqCst)
}

/// Opens or closes WebKit's picker: open while a call's entry is live in the
/// main window and calls are not disabled.
pub fn set_open(open: bool) {
    let open = open && installed();
    if OPEN.swap(open, Ordering::SeqCst) != open {
        tell(if open {
            "gate open: a call is live"
        } else {
            "gate closed"
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn screen_sharing_needs_a_webkit_it_was_shown_to_work_on() {
        assert_eq!(webkit_build("21624.5.1.11.3"), Some(21624));
        assert!(webkit_build("21624.5.1.11.3").unwrap() >= OLDEST_WEBKIT);
        // macOS 15's and macOS 14's WebKit.
        assert!(webkit_build("20621.1.15.11.10").unwrap() < OLDEST_WEBKIT);
        assert!(webkit_build("19618.3.11.11.5").unwrap() < OLDEST_WEBKIT);
        assert_eq!(webkit_build("unknown"), None);
    }

    #[test]
    fn only_the_call_frame_of_the_main_window_is_ever_answered_with_a_picker() {
        let call = source(true, false, true, CALL_PATH);
        assert_eq!(call, Source::CallFrame);
        assert_eq!(decision(call, true), SCREEN_PROMPT);
        assert_eq!(decision(call, false), DENY, "no call live");
        for (other, expected) in [
            (source(true, true, true, "/index.html"), Source::AppPage),
            (source(true, false, true, "/other.html"), Source::AppFrame),
            (source(true, false, false, CALL_PATH), Source::OtherOrigin),
            (source(false, false, true, CALL_PATH), Source::OtherWindow),
        ] {
            assert_eq!(other, expected);
            assert_eq!(decision(other, true), DENY, "{other:?}");
            assert_eq!(decision(other, false), DENY, "{other:?}");
        }
    }
}
