//! WebView2's side of the capture requests (Windows; see `media_permission`).
//!
//! The answers the app gives are never stored in the WebView2 profile, but
//! for notifications, so a later request is always put to the app again;
//! the microphone and camera decisions an earlier build let the profile
//! store for the app's own origin are cleared at start, and other origins'
//! are kept. Until that is done every request for the microphone or the
//! camera is refused and every screen capture canceled, and the window
//! opens the app only once it is done (`guard`'s `done`). After it, a
//! request for the microphone or the camera is refused unless the frame
//! that asks is of the app's origin, and a screen capture is canceled
//! unless the frame that starts it is and `screen` says it may start. The
//! three are set up one by one, so that one that fails leaves the others
//! in place; if any fails, nothing is ever captured (`done(false)`).
//!
//! Written against `webview2-com` and checked by type only: no Windows host
//! runs the suites.

use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc, Mutex,
};

use webview2_com::{
    GetNonDefaultPermissionSettingsCompletedHandler,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2PermissionRequestedEventArgs3, ICoreWebView2Profile4,
        ICoreWebView2_13, ICoreWebView2_27, COREWEBVIEW2_PERMISSION_KIND,
        COREWEBVIEW2_PERMISSION_KIND_CAMERA, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
        COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS, COREWEBVIEW2_PERMISSION_STATE_DEFAULT,
        COREWEBVIEW2_PERMISSION_STATE_DENY,
    },
    PermissionRequestedEventHandler, ScreenCaptureStartingEventHandler,
    SetPermissionStateCompletedHandler,
};
use windows::core::{Interface, HSTRING, PWSTR};

fn is_media(kind: COREWEBVIEW2_PERMISSION_KIND) -> bool {
    kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE || kind == COREWEBVIEW2_PERMISSION_KIND_CAMERA
}

/// Sets the webview up as the module says. `is_app` says whether an
/// address or an origin is the app's own; `done` is called once, with
/// whether all of it was set up.
pub fn guard(
    webview: &ICoreWebView2,
    is_app: impl Fn(&str) -> bool + Clone + 'static,
    screen: impl Fn() -> bool + 'static,
    done: impl FnOnce(bool) + 'static,
) {
    let ready = Arc::new(AtomicBool::new(false));
    let mut installed = true;
    if let Err(err) = answers(webview, is_app.clone(), ready.clone()) {
        eprintln!("failed to guard microphone and camera requests: {err}");
        installed = false;
    }
    if let Err(err) = screen_starts(webview, is_app.clone(), screen, ready.clone()) {
        eprintln!("failed to guard screen capture: {err}");
        installed = false;
    }
    let done = Once::new(move |cleared: bool| {
        if installed && cleared {
            ready.store(true, Ordering::SeqCst);
        }
        done(installed && cleared);
    });
    if let Err(err) = clear_stored(webview, is_app, done.clone()) {
        eprintln!("failed to clear the stored capture decisions: {err}");
        done.call(false);
    }
}

/// A completion that runs once, from whichever handler gets there first.
struct Once(Arc<Mutex<Option<Box<dyn FnOnce(bool)>>>>);

impl Clone for Once {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

impl Once {
    fn new(done: impl FnOnce(bool) + 'static) -> Self {
        Self(Arc::new(Mutex::new(Some(Box::new(done)))))
    }

    fn call(&self, ok: bool) {
        let done = self.0.lock().ok().and_then(|mut done| done.take());
        if let Some(done) = done {
            done(ok);
        }
    }
}

/// Cancels every screen capture of the webview (the private window).
pub fn deny_screen(webview: &ICoreWebView2) -> windows::core::Result<()> {
    let mut token = 0i64;
    unsafe {
        webview
            .cast::<ICoreWebView2_27>()?
            .add_ScreenCaptureStarting(
                &ScreenCaptureStartingEventHandler::create(Box::new(|_, args| {
                    if let Some(args) = args {
                        args.SetCancel(true)?;
                    }
                    Ok(())
                })),
                &mut token,
            )
    }
}

/// Added after Wry's handler, which gives the app's answer: stores none,
/// and refuses one of a frame of another origin.
fn answers(
    webview: &ICoreWebView2,
    is_app: impl Fn(&str) -> bool + 'static,
    ready: Arc<AtomicBool>,
) -> windows::core::Result<()> {
    let mut token = 0i64;
    unsafe {
        webview.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else {
                    return Ok(());
                };
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                let known = args.PermissionKind(&mut kind).is_ok();
                // The profile keeps this one: notifications allowed once
                // would otherwise be asked for anew after every start.
                if known && kind == COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS {
                    return Ok(());
                }
                // An answer the profile would store is one the app cannot
                // take back: such a request is refused.
                let unsaved = args
                    .cast::<ICoreWebView2PermissionRequestedEventArgs3>()
                    .and_then(|args| args.SetSavesInProfile(false))
                    .is_ok();
                if known && !is_media(kind) {
                    return Ok(());
                }
                let mut uri = PWSTR::null();
                let asker = args
                    .Uri(&mut uri)
                    .map(|()| webview2_com::take_pwstr(uri))
                    .ok();
                if !known
                    || !unsaved
                    || !ready.load(Ordering::SeqCst)
                    || !asker.as_deref().is_some_and(&is_app)
                {
                    args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
                }
                Ok(())
            })),
            &mut token,
        )
    }
}

/// Cancels a screen capture unless the frame that starts it is the app's
/// and `screen` allows it.
fn screen_starts(
    webview: &ICoreWebView2,
    is_app: impl Fn(&str) -> bool + 'static,
    screen: impl Fn() -> bool + 'static,
    ready: Arc<AtomicBool>,
) -> windows::core::Result<()> {
    let mut token = 0i64;
    unsafe {
        webview
            .cast::<ICoreWebView2_27>()?
            .add_ScreenCaptureStarting(
                &ScreenCaptureStartingEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else {
                        return Ok(());
                    };
                    let source = args.OriginalSourceFrameInfo().and_then(|frame| {
                        let mut source = PWSTR::null();
                        frame.Source(&mut source)?;
                        Ok(webview2_com::take_pwstr(source))
                    });
                    let allowed = ready.load(Ordering::SeqCst)
                        && source.as_deref().is_ok_and(&is_app)
                        && screen();
                    if !allowed {
                        args.SetCancel(true)?;
                    }
                    Ok(())
                })),
                &mut token,
            )
    }
}

/// Clears the microphone and camera decisions the profile stored for the
/// app's origin, then calls `done` with whether every one was cleared.
fn clear_stored(
    webview: &ICoreWebView2,
    is_app: impl Fn(&str) -> bool + 'static,
    done: Once,
) -> windows::core::Result<()> {
    unsafe {
        let profile = webview
            .cast::<ICoreWebView2_13>()?
            .Profile()?
            .cast::<ICoreWebView2Profile4>()?;
        let clearing = profile.clone();
        profile.GetNonDefaultPermissionSettings(
            &GetNonDefaultPermissionSettingsCompletedHandler::create(Box::new(
                move |result, settings| {
                    let read = (|| -> windows::core::Result<Vec<_>> {
                        result?;
                        let mut stored = Vec::new();
                        let Some(settings) = settings else {
                            return Ok(stored);
                        };
                        let mut count = 0u32;
                        settings.Count(&mut count)?;
                        for index in 0..count {
                            let setting = settings.GetValueAtIndex(index)?;
                            let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                            setting.PermissionKind(&mut kind)?;
                            let mut origin = PWSTR::null();
                            setting.PermissionOrigin(&mut origin)?;
                            let origin = webview2_com::take_pwstr(origin);
                            if is_media(kind) && is_app(&origin) {
                                stored.push((kind, origin));
                            }
                        }
                        Ok(stored)
                    })();
                    let stored = match read {
                        Ok(stored) => stored,
                        Err(err) => {
                            eprintln!("failed to read the stored capture decisions: {err}");
                            done.call(false);
                            return Ok(());
                        }
                    };
                    if stored.is_empty() {
                        done.call(true);
                        return Ok(());
                    }
                    let left = Arc::new(AtomicUsize::new(stored.len()));
                    let failed = Arc::new(AtomicBool::new(false));
                    // Called once per decision: by its completion, or when
                    // it could not be asked for.
                    let one = Arc::new(move |result: windows::core::Result<()>| {
                        if let Err(err) = result {
                            eprintln!("failed to clear a stored capture decision: {err}");
                            failed.store(true, Ordering::SeqCst);
                        }
                        if left.fetch_sub(1, Ordering::SeqCst) == 1 {
                            done.call(!failed.load(Ordering::SeqCst));
                        }
                    });
                    for (kind, origin) in stored {
                        let finish = one.clone();
                        let set = clearing.SetPermissionState(
                            kind,
                            &HSTRING::from(origin),
                            COREWEBVIEW2_PERMISSION_STATE_DEFAULT,
                            &SetPermissionStateCompletedHandler::create(Box::new(move |result| {
                                finish(result);
                                Ok(())
                            })),
                        );
                        if let Err(err) = set {
                            one(Err(err));
                        }
                    }
                    Ok(())
                },
            )),
        )
    }
}
