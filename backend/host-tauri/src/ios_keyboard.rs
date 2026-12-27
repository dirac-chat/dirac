//! The keyboard on iOS and iPadOS: what the system puts beside it, and where
//! it was, for the log.
//!
//! The page keeps clear of the keyboard by itself (`pageStaysPut.ts` of the
//! web client). Three things only the app can do:
//!
//! - It leaves out the bar WebKit puts on top of an iPhone's keyboard: the
//!   arrows to the next field and the check mark, 45 points that a phone on its
//!   side does not have. A tap beside the field puts the keyboard away, as in
//!   every app; WebKit does that itself.
//! - It leaves WebKit's buttons off the bar an attached keyboard brings: bold,
//!   italic, underline and the arrows to the next field, which stand over the
//!   page. The system's own part of the bar (the keyboard's menu with its
//!   languages, and dictation) is not the app's to remove.
//! - It holds the page in its place while the keyboard comes and goes. WebKit
//!   then scrolls the page by the keyboard's height before the page has heard
//!   of it, and the page would be seen to jump. At any other time a scroll is
//!   left to the page, so that the caret shows even if the page did not make
//!   room for the keyboard.
//!
//! The log takes numbers only: frames, heights and how far the page is
//! scrolled, at each change of the keyboard and each scroll of the page.

use std::{
    sync::{
        OnceLock,
        atomic::{AtomicU32, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use block2::RcBlock;
use objc2::{
    MainThreadMarker, MainThreadOnly, class, define_class, msg_send,
    rc::Retained,
    runtime::{AnyClass, AnyObject, Imp, NSObject, Sel},
    sel,
};
use objc2_foundation::{
    NSArray, NSDictionary, NSNotification, NSNotificationCenter, NSNotificationName, NSNumber,
    NSPoint, NSRect, NSString, ns_string,
};
use objc2_ui_kit::{
    UIKeyboardDidChangeFrameNotification, UIKeyboardFrameEndUserInfoKey,
    UIKeyboardIsLocalUserInfoKey, UIKeyboardWillChangeFrameNotification,
    UIKeyboardWillHideNotification,
};
use tauri::{Runtime, Webview};

/// How long after a change the page is asked how it stands: the keyboard has
/// come up by then and the page has made room for it.
const SETTLED: Duration = Duration::from_millis(600);

/// How long the page is held once a change of the keyboard is announced.
const HELD: Duration = Duration::from_millis(450);

/// How many scrolls of the page are logged after a change of the keyboard. In
/// its place the page does not scroll at all.
const SCROLLS: u32 = 40;

/// What the page says of itself, as numbers.
const PAGE: &str = r"(() => {
  const view = window.visualViewport;
  const root = document.documentElement;
  const field = document.activeElement?.getBoundingClientRect();
  return [
    root.clientHeight, window.innerHeight, view.height, view.offsetTop, window.scrollY,
    parseFloat(root.style.getPropertyValue('--keyboard-cover')) || 0,
    field ? field.top : -1, field ? field.bottom : -1,
  ].map(Math.round).join(' ');
})()";

/// Leaves WebKit's buttons off the keyboard and logs the keyboard from now on.
/// For the app's one webview, on the main thread, as its page loads.
///
/// # Safety
///
/// `view` is null or a live WKWebView.
pub unsafe fn set_up<R: Runtime>(webview: &Webview<R>, view: *mut AnyObject) {
    static DONE: OnceLock<()> = OnceLock::new();
    let Some(main) = MainThreadMarker::new() else {
        return;
    };
    // SAFETY: by this function's contract.
    let Some(view) = (unsafe { Retained::retain(view) }) else {
        return;
    };
    if DONE.set(()).is_err() {
        return;
    }
    plain_bar(&view);
    no_accessory(&view);
    follow(webview.clone(), view, main);
}

/// The method behind a property that is an object.
type Property = unsafe extern "C-unwind" fn(&AnyObject, Sel) -> *mut AnyObject;

/// Gives the webview's own class (Wry's, below WKWebView) an
/// `inputAssistantItem` that leaves out what WebKit adds.
fn plain_bar(view: &AnyObject) {
    unsafe extern "C-unwind" fn plain(view: &AnyObject, _: Sel) -> *mut AnyObject {
        // SAFETY: WKWebView answers `inputAssistantItem`, as every UIResponder
        // does, with an item whose groups are arrays of button groups.
        unsafe {
            let item: *mut AnyObject =
                msg_send![super(view, class!(WKWebView)), inputAssistantItem];
            if !item.is_null() {
                let none = NSArray::<AnyObject>::new();
                let _: () = msg_send![item, setTrailingBarButtonGroups: &*none];
            }
            item
        }
    }
    // SAFETY: it gives the item WebKit made.
    unsafe {
        answer(view, sel!(inputAssistantItem), plain);
    }
}

/// Gives the webview's own class an `inputAccessoryView` that is none. WebKit
/// asks its webview for the view above the keyboard, so that an app can put its
/// own there by overriding this public property of every UIResponder.
fn no_accessory(view: &AnyObject) {
    unsafe extern "C-unwind" fn none(_: &AnyObject, _: Sel) -> *mut AnyObject {
        std::ptr::null_mut()
    }
    // SAFETY: the property may be nil.
    unsafe {
        answer(view, sel!(inputAccessoryView), none);
    }
}

/// Has the webview's own class (Wry's, below WKWebView) answer `property`, one
/// that gives an object, with `with`, whether or not Wry answers it already.
///
/// # Safety
///
/// `property` is one of an object, and `with` keeps to what UIKit says of it.
unsafe fn answer(view: &AnyObject, property: Sel, with: Property) {
    let class: *const AnyClass = view.class();
    // SAFETY: `Property` is the signature given with it, and by this function's
    // contract that of the property. The class is a subclass only this app has.
    unsafe {
        objc2::ffi::class_replaceMethod(
            class.cast_mut(),
            property,
            std::mem::transmute::<Property, Imp>(with),
            c"@@:".as_ptr(),
        );
    }
}

/// How many more scrolls of the page are logged.
static SCROLLS_LEFT: AtomicU32 = AtomicU32::new(0);

/// Until when the page is held, in milliseconds since the watch began.
static HELD_UNTIL: AtomicU64 = AtomicU64::new(0);

/// Milliseconds since the watch began.
fn now() -> u64 {
    static BEGAN: OnceLock<Instant> = OnceLock::new();
    BEGAN.get_or_init(Instant::now).elapsed().as_millis() as u64
}

fn follow<R: Runtime>(webview: Webview<R>, view: Retained<AnyObject>, main: MainThreadMarker) {
    watch_scrolls(&view, main);
    let on =
        |name: &NSNotificationName, what: &'static str| {
            let webview = webview.clone();
            let view = view.clone();
            let block = RcBlock::new(move |notification: std::ptr::NonNull<NSNotification>| {
                // SAFETY: the notification is alive while it is delivered, on the
                // main thread.
                changed(what, unsafe { notification.as_ref() }, &view);
                ask_page(webview.clone());
            });
            // SAFETY: called on the thread the notification is posted on, the main one.
            let observer =
                unsafe {
                    NSNotificationCenter::defaultCenter()
                        .addObserverForName_object_queue_usingBlock(Some(name), None, None, &block)
                };
            // For as long as the app runs.
            std::mem::forget(observer);
        };
    // SAFETY: names UIKit defines.
    unsafe {
        on(UIKeyboardWillChangeFrameNotification, "will change");
        on(UIKeyboardDidChangeFrameNotification, CHANGED);
        on(UIKeyboardWillHideNotification, "will hide");
    }
}

/// The change is over; the others announce one.
const CHANGED: &str = "changed";

/// `x y width height`, in whole points.
fn numbers(frame: NSRect) -> String {
    let NSRect { origin, size } = frame;
    format!(
        "{:.0} {:.0} {:.0} {:.0}",
        origin.x, origin.y, size.width, size.height
    )
}

fn changed(what: &str, notification: &NSNotification, view: &AnyObject) {
    SCROLLS_LEFT.store(SCROLLS, Ordering::Relaxed);
    if what != CHANGED {
        HELD_UNTIL.store(now() + HELD.as_millis() as u64, Ordering::Relaxed);
    }
    let info = notification.userInfo();
    let value = |key: &NSString| -> Option<Retained<AnyObject>> {
        let info: &NSDictionary = info.as_deref()?;
        // SAFETY: the keys of the notification's dictionary are strings.
        unsafe { msg_send![info, objectForKey: key] }
    };
    // SAFETY: UIKit gives the frame as an NSValue of a CGRect and whether the
    // keyboard is this app's as an NSNumber; the views answer with rectangles.
    unsafe {
        let keyboard: Option<NSRect> =
            value(UIKeyboardFrameEndUserInfoKey).map(|value| msg_send![&*value, CGRectValue]);
        let own = value(UIKeyboardIsLocalUserInfoKey)
            .and_then(|value| value.downcast::<NSNumber>().ok())
            .is_none_or(|own| own.boolValue());
        let window: Option<Retained<AnyObject>> = msg_send![view, window];
        let on_screen: Option<NSRect> = window.as_ref().map(|window| {
            let bounds: NSRect = msg_send![&**window, bounds];
            let nowhere: Option<&AnyObject> = None;
            msg_send![&**window, convertRect: bounds, toWindow: nowhere]
        });
        let page: NSRect = msg_send![view, frame];
        tracing::info!(
            what,
            keyboard = keyboard.map(numbers),
            own,
            window = on_screen.map(numbers),
            webview = numbers(page),
            "keyboard"
        );
    }
}

/// Logs how the page stands once the keyboard has settled.
fn ask_page<R: Runtime>(webview: Webview<R>) {
    static ASKED: AtomicU32 = AtomicU32::new(0);
    let turn = ASKED.fetch_add(1, Ordering::Relaxed) + 1;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SETTLED).await;
        if ASKED.load(Ordering::Relaxed) != turn {
            return;
        }
        let asked = webview.eval_with_callback(PAGE, |page| {
            tracing::info!(
                page = page.trim_matches('"'),
                "layout inner visible offset scrolled covered field-top field-bottom"
            );
        });
        if let Err(error) = asked {
            tracing::warn!(%error, "the page was not asked about the keyboard");
        }
    });
}

/// How far the page is scrolled is a property others can observe.
fn watch_scrolls(view: &AnyObject, main: MainThreadMarker) {
    let this = Watcher::alloc(main).set_ivars(());
    // SAFETY: NSObject's initializer; and the observer outlives what it
    // observes, both living as long as the app.
    unsafe {
        let watcher: Retained<Watcher> = msg_send![super(this), init];
        let scroll: Retained<NSObject> = msg_send![view, scrollView];
        let context: *mut std::ffi::c_void = std::ptr::null_mut();
        let _: () = msg_send![
            &*scroll,
            addObserver: &*watcher,
            forKeyPath: ns_string!("contentOffset"),
            options: 0usize,
            context: context
        ];
        std::mem::forget(watcher);
    }
}

define_class!(
    // SAFETY: NSObject has no rules for its subclasses, and this one no Drop.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = ()]
    struct Watcher;

    impl Watcher {
        #[unsafe(method(observeValueForKeyPath:ofObject:change:context:))]
        fn scrolled(
            &self,
            _path: Option<&NSString>,
            scroll: Option<&AnyObject>,
            _change: Option<&AnyObject>,
            _context: *mut std::ffi::c_void,
        ) {
            let Some(scroll) = scroll else {
                return;
            };
            // SAFETY: a property of the scroll view observed above, on the
            // main thread. Setting it comes back here, with nothing to do.
            let at: NSPoint = unsafe { msg_send![scroll, contentOffset] };
            let hold = now() < HELD_UNTIL.load(Ordering::Relaxed) && (at.x != 0.0 || at.y != 0.0);
            if hold {
                let _: () = unsafe { msg_send![scroll, setContentOffset: NSPoint::new(0.0, 0.0)] };
            }
            let log = SCROLLS_LEFT
                .try_update(Ordering::Relaxed, Ordering::Relaxed, |left| left.checked_sub(1));
            if log.is_ok() {
                tracing::info!(
                    x = at.x.round(),
                    y = at.y.round(),
                    held = hold,
                    ms = now(),
                    "the page was scrolled"
                );
            }
        }
    }
);
