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
        // GTK takes no size for a window that is not: `take_size` keeps it to
        // one there.
        .resizable(cfg!(target_os = "linux"))
        .maximizable(false)
        .visible(false)
        .center()
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false)
        .on_permission_request(|_, _| tauri::webview::PermissionResponse::Deny);
    // Windows leaves room for it around the page, which shows.
    #[cfg(windows)]
    {
        window = window.shadow(false);
    }
    if let Some(script) = appearance::now_for_the_page(app) {
        window = window.initialization_script(script);
    }
    // As the app's window has it: webviews of one app share their settings.
    if let Some(proxy) = desktop::launch_proxy_for_webview() {
        window = window.proxy_url(proxy);
    }
    let window = window.build()?;
    desktop::deny_screen(&window);
    #[cfg(windows)]
    round_corners(&window);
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

/// As the update window has them.
#[cfg(windows)]
fn round_corners(window: &tauri::WebviewWindow) {
    use windows::Win32::{
        Foundation::HWND,
        Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND},
    };
    if let Ok(handle) = window.hwnd() {
        let round = DWMWCP_ROUND;
        // SAFETY: the attribute's own type, for a window that is there. An
        // older Windows does not know it, and keeps the corners.
        let _ = unsafe {
            DwmSetWindowAttribute(
                HWND(handle.0 as _),
                DWMWA_WINDOW_CORNER_PREFERENCE,
                std::ptr::from_ref(&round).cast(),
                size_of_val(&round) as u32,
            )
        };
    }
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

#[cfg(not(target_os = "linux"))]
fn take_size(window: &tauri::WebviewWindow, size: LogicalSize<f64>) -> tauri::Result<()> {
    window.set_size(size)
}

#[cfg(target_os = "linux")]
fn take_size(window: &tauri::WebviewWindow, size: LogicalSize<f64>) -> tauri::Result<()> {
    window.set_min_size(Some(size))?;
    window.set_max_size(Some(size))?;
    window.set_size(size)
}

#[cfg(not(target_os = "linux"))]
fn center(window: &tauri::WebviewWindow, _size: LogicalSize<f64>) -> tauri::Result<()> {
    window.center()
}

/// By the size it is about to have: the window says that of before.
#[cfg(target_os = "linux")]
fn center(window: &tauri::WebviewWindow, size: LogicalSize<f64>) -> tauri::Result<()> {
    let monitor = match window.current_monitor()? {
        Some(monitor) => monitor,
        None => match window.primary_monitor()? {
            Some(monitor) => monitor,
            None => return window.center(),
        },
    };
    let scale = monitor.scale_factor();
    let at = monitor.position().to_logical::<f64>(scale);
    let screen = monitor.size().to_logical::<f64>(scale);
    window.set_position(tauri::LogicalPosition::new(
        at.x + (screen.width - size.width) / 2.0,
        at.y + (screen.height - size.height) / 2.0,
    ))
}

/// The page's question needs this height: the window takes it, and shows.
#[tauri::command]
pub fn question_window_fits(webview: tauri::WebviewWindow, height: f64) -> Result<(), String> {
    if webview.label() != LABEL {
        return Err("only the small window fits its question".to_owned());
    }
    let height = if height.is_finite() { height } else { HEIGHT };
    let fit = || -> tauri::Result<()> {
        let size = LogicalSize::new(WIDTH, height.clamp(80.0, HIGHEST));
        take_size(&webview, size)?;
        if !webview.is_visible()? {
            center(&webview, size)?;
            webview.show()?;
            webview.set_focus()?;
        }
        Ok(())
    };
    fit().map_err(|err| err.to_string())
}
