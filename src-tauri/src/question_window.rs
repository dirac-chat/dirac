//! The small window for what the tray's menu asks for while the app's window
//! is away: the app's own page, which shows nothing but the open question
//! (`web/src/questionWindow.tsx`), as large as that needs. It opens for a
//! question, comes to the front once, and goes with the answer; the app's
//! window stays where it is.

use tauri::{
    webview::NewWindowResponse, AppHandle, LogicalSize, Manager, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};

use crate::{appearance, desktop, questions};

pub(crate) const LABEL: &str = "questions";

const WIDTH: f64 = 440.0;
/// Before the page has said how high its question is.
const HEIGHT: f64 = 200.0;
const HIGHEST: f64 = 640.0;

/// Opens it for a question asked just now, or brings it to the front.
pub(crate) fn raise(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        // One not measured yet shows once it is (`question_window_fits`).
        if window.is_visible().unwrap_or(false) {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        return;
    }
    let app = app.clone();
    // Made on another thread than the one that waits for its webview.
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(err) = open(&app) {
            eprintln!("failed to open the small window: {err}");
        }
    });
}

fn open(app: &AppHandle) -> tauri::Result<()> {
    let (theme, background) = appearance::for_new_window(app);
    let mut window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html".into()))
        .title("Dirac")
        .theme(theme)
        .background_color(background)
        .inner_size(WIDTH, HEIGHT)
        .decorations(false)
        .resizable(false)
        .maximizable(false)
        .visible(false)
        .center()
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false)
        .on_permission_request(|_, _| tauri::webview::PermissionResponse::Deny);
    if let Some(script) = appearance::now_for_the_page(app) {
        window = window.initialization_script(script);
    }
    // As the app's window has it: webviews of one app share their settings.
    if let Some(proxy) = desktop::launch_proxy_for_webview() {
        window = window.proxy_url(proxy);
    }
    let window = window.build()?;
    desktop::deny_screen(&window);
    #[cfg(target_os = "macos")]
    window.with_webview(|webview| {
        // SAFETY: Wry's WKWebView of this window, on the main thread.
        if let Err(why) =
            unsafe { crate::wkwebview_capture::restrict_other_window(webview.inner()) }
        {
            eprintln!("screen capture could not be turned off in the small window: {why}");
        }
    })?;
    let closing = app.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            questions::small_closed(&closing);
        }
    });
    // Named by its question, or closed if that was answered meanwhile.
    questions::tell(app);
    Ok(())
}

/// Closes it once nothing is to show in it, and names it by what does, for
/// the taskbar and screen readers. On the main thread.
pub(crate) fn keep(app: &AppHandle, title: Option<&str>) {
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    let _ = match title {
        Some(title) => window.set_title(title),
        None => window.destroy(),
    };
}

/// The page's question needs this height: the window takes it, and shows.
#[tauri::command]
pub fn question_window_fits(webview: tauri::WebviewWindow, height: f64) -> Result<(), String> {
    if webview.label() != LABEL {
        return Err("only the small window fits its question".to_owned());
    }
    let height = if height.is_finite() { height } else { HEIGHT };
    let fit = || -> tauri::Result<()> {
        webview.set_size(LogicalSize::new(WIDTH, height.clamp(80.0, HIGHEST)))?;
        if !webview.is_visible()? {
            webview.center()?;
            webview.show()?;
            webview.set_focus()?;
        }
        Ok(())
    };
    fit().map_err(|err| err.to_string())
}
