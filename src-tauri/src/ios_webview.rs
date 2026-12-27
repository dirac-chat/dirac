//! What the webview calls itself on iOS and iPadOS.
//!
//! On an iPad WKWebView asks for pages made for a computer and names a Mac in
//! its user agent, word for word what the macOS app's webview says. The web
//! client would take the app for the desktop app and ask it for a tray, a
//! title bar and updates it does not have. So the iPad app says what it is,
//! in the words WKWebView itself uses there for pages in their mobile form.
//! An iPhone's webview says so by itself.

/// WebKit's own user agent on an iPad in the mobile form. The version in it
/// no longer follows the system's: WebKit froze it.
pub const IPAD: &str = "Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

/// The user agent the app's webview is given, or None to leave its own.
#[cfg(target_os = "ios")]
pub fn user_agent() -> Option<&'static str> {
    on_ipad().then_some(IPAD)
}

/// Whether the device is an iPad, whatever the size of the app's window.
#[cfg(target_os = "ios")]
fn on_ipad() -> bool {
    use objc2::{class, msg_send, rc::Retained, runtime::NSObject};
    /// `UIUserInterfaceIdiomPad`.
    const PAD: isize = 1;
    // SAFETY: `+[UIDevice currentDevice]` returns the shared UIDevice, and
    // `userInterfaceIdiom` is an NSInteger property of it. The app's entry
    // point calls this on the main thread.
    let idiom: isize = unsafe {
        let device: Retained<NSObject> = msg_send![class!(UIDevice), currentDevice];
        msg_send![&*device, userInterfaceIdiom]
    };
    idiom == PAD
}

/// Leaves the page to the page, once it has loaded: the system neither
/// scrolls it nor previews its links, and what an attached keyboard types
/// goes to it, also before anything was touched.
#[cfg(target_os = "ios")]
pub fn settle<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    use objc2::{msg_send, rc::Retained, runtime::NSObject};
    /// `UIScrollViewContentInsetAdjustmentNever`: the page keeps clear of the
    /// system's bars itself (`env(safe-area-inset-*)`).
    const NEVER: isize = 2;
    let page = webview.clone();
    let set = webview.with_webview(move |webview| {
        let webview: *mut NSObject = webview.inner().cast();
        // SAFETY: Tauri hands over its WKWebView, on the main thread; these
        // are properties of it and of its UIScrollView.
        unsafe {
            let _: () = msg_send![webview, setAllowsLinkPreview: false];
            let _: () = msg_send![webview, setAllowsBackForwardNavigationGestures: false];
            let scroll: Retained<NSObject> = msg_send![webview, scrollView];
            let _: () = msg_send![&*scroll, setBounces: false];
            let _: () = msg_send![&*scroll, setAlwaysBounceVertical: false];
            let _: () = msg_send![&*scroll, setAlwaysBounceHorizontal: false];
            let _: () = msg_send![&*scroll, setContentInsetAdjustmentBehavior: NEVER];
            let _: bool = msg_send![webview, becomeFirstResponder];
        }
        // SAFETY: the same WKWebView, alive for as long as the app's window.
        unsafe { dirac_host_tauri::ios_keyboard::set_up(&page, webview.cast()) };
    });
    if let Err(error) = set {
        eprintln!("the webview could not be set up: {error}");
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn an_ipad_does_not_pass_for_a_mac() {
        assert!(super::IPAD.contains("iPad"));
        assert!(!super::IPAD.contains("Macintosh"));
    }
}
