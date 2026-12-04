//! WebView2's side of the capture requests (Windows; see `media_permission`).
//!
//! The answers the app gives are never stored in the WebView2 profile, so a
//! later request is always put to the app again; the microphone and camera
//! decisions an earlier build let the profile store are cleared at start.
//! A screen capture, which WebView2 does not put to the app as a permission
//! request, is cancelled unless `screen` says it may start.
//!
//! Written against `webview2-com` and checked by type only: no Windows host
//! runs the suites.

use webview2_com::{
    GetNonDefaultPermissionSettingsCompletedHandler,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2PermissionRequestedEventArgs3, ICoreWebView2Profile4,
        ICoreWebView2_13, ICoreWebView2_27, COREWEBVIEW2_PERMISSION_KIND,
        COREWEBVIEW2_PERMISSION_KIND_CAMERA, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
        COREWEBVIEW2_PERMISSION_STATE_DEFAULT,
    },
    PermissionRequestedEventHandler, ScreenCaptureStartingEventHandler,
    SetPermissionStateCompletedHandler,
};
use windows::core::{Interface, HSTRING, PWSTR};

/// Sets the webview up as the module says.
pub fn guard(
    webview: &ICoreWebView2,
    screen: impl Fn() -> bool + 'static,
) -> windows::core::Result<()> {
    let mut token = 0i64;
    unsafe {
        // Added after Wry's handler, which gives the app's answer.
        webview.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                if let Some(args) = args {
                    args.cast::<ICoreWebView2PermissionRequestedEventArgs3>()?
                        .SetSavesInProfile(false)?;
                }
                Ok(())
            })),
            &mut token,
        )?;
        webview
            .cast::<ICoreWebView2_27>()?
            .add_ScreenCaptureStarting(
                &ScreenCaptureStartingEventHandler::create(Box::new(move |_, args| {
                    if let Some(args) = args {
                        if !screen() {
                            args.SetCancel(true)?;
                        }
                    }
                    Ok(())
                })),
                &mut token,
            )?;
        let profile = webview
            .cast::<ICoreWebView2_13>()?
            .Profile()?
            .cast::<ICoreWebView2Profile4>()?;
        let clearing = profile.clone();
        profile.GetNonDefaultPermissionSettings(
            &GetNonDefaultPermissionSettingsCompletedHandler::create(Box::new(
                move |result, settings| {
                    result?;
                    let Some(settings) = settings else {
                        return Ok(());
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
                        if kind != COREWEBVIEW2_PERMISSION_KIND_MICROPHONE
                            && kind != COREWEBVIEW2_PERMISSION_KIND_CAMERA
                        {
                            continue;
                        }
                        clearing.SetPermissionState(
                            kind,
                            &HSTRING::from(origin),
                            COREWEBVIEW2_PERMISSION_STATE_DEFAULT,
                            &SetPermissionStateCompletedHandler::create(Box::new(|_| Ok(()))),
                        )?;
                    }
                    Ok(())
                },
            )),
        )?;
    }
    Ok(())
}
