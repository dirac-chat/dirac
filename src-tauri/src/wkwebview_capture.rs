//! WKWebView's side of the capture requests (macOS; see `media_permission`).
//!
//! Wry puts the microphone and the camera to the app, but has no say over
//! screen capture: a page could reach WebKit's own screen picker outside a
//! call. Screen capture is therefore turned off in every window, through
//! `WKPreferences`' private `_setScreenCaptureEnabled:` where WebKit has it.
//! Where it has not, screen capture is not known to be off, and the web
//! client offers no screen sharing on macOS either way. Sharing the screen
//! comes back once a macOS host has checked a way that keeps it to a call.
//!
//! Checked by type only: no macOS host runs the suites.

use std::ffi::c_void;

use objc2::{
    msg_send,
    runtime::{AnyObject, Bool},
    sel,
};

/// Turns screen capture off in the WKWebView `view` points to, or says why
/// it could not.
///
/// # Safety
///
/// `view` is a live `WKWebView`, and this runs on the main thread.
pub unsafe fn screen_capture_off(view: *mut c_void) -> Result<(), &'static str> {
    let view = unsafe { (view as *mut AnyObject).as_ref() }.ok_or("no web view")?;
    let configuration: *mut AnyObject = unsafe { msg_send![view, configuration] };
    let configuration = unsafe { configuration.as_ref() }.ok_or("no configuration")?;
    let preferences: *mut AnyObject = unsafe { msg_send![configuration, preferences] };
    let preferences = unsafe { preferences.as_ref() }.ok_or("no preferences")?;
    let known: Bool =
        unsafe { msg_send![preferences, respondsToSelector: sel!(_setScreenCaptureEnabled:)] };
    if !known.as_bool() {
        return Err("this WebKit cannot turn screen capture off");
    }
    let () = unsafe { msg_send![preferences, _setScreenCaptureEnabled: Bool::NO] };
    Ok(())
}
