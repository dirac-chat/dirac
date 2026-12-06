//! The screen capture probe of the macOS test build (cargo feature
//! `capture-probe`, which a release build leaves out, and with it this module
//! and its script).
//!
//! It writes one plain-text file, `~/Library/Logs/<identifier>/capture-probe.txt`:
//! the macOS and WebKit versions, whether WebKit has what keeps screen capture
//! to a call (`wkwebview_capture`), and every screen capture request with
//! where it stands against the calls (before the first, during one, after
//! one), where it came from and how it ended. Times are seconds since the
//! app started. Nothing names an account, a room or a server.
//!
//! The page gets a few buttons that ask for the screen from the page itself,
//! from a frame made then, and from the call's frame (`capture_probe.js`).
//! A script left as `probe-run.js` beside the file is run in the main window
//! (with a user gesture, as WebKit runs evaluated scripts) and removed.

use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::PathBuf,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};

const SCRIPT: &str = include_str!("capture_probe.js");

struct Probe {
    file: Option<PathBuf>,
    started: Instant,
    /// Calls seen so far, and whether one is live.
    calls: u32,
    live: bool,
}

static PROBE: LazyLock<Mutex<Probe>> = LazyLock::new(|| {
    Mutex::new(Probe {
        file: None,
        started: Instant::now(),
        calls: 0,
        live: false,
    })
});

fn probe() -> std::sync::MutexGuard<'static, Probe> {
    PROBE.lock().unwrap_or_else(|p| p.into_inner())
}

/// Writes one line, with the time and where it stands against the calls.
pub fn note(text: &str) {
    let mut probe = probe();
    if text.starts_with("gate open") {
        probe.calls += 1;
        probe.live = true;
    } else if text.starts_with("gate closed") {
        probe.live = false;
    }
    let phase = match (probe.calls, probe.live) {
        (0, _) => "before any call".to_owned(),
        (n, true) => format!("during call {n}"),
        (n, false) => format!("after call {n}"),
    };
    let line = format!(
        "{:>9.3}  [{phase}]  {}\n",
        probe.started.elapsed().as_secs_f64(),
        text.replace('\n', " ")
    );
    if let Some(file) = &probe.file {
        if let Ok(mut out) = OpenOptions::new().create(true).append(true).open(file) {
            let _ = out.write_all(line.as_bytes());
        }
    }
}

/// A line from the page's script.
#[tauri::command]
pub fn probe_note(text: String) {
    note(&format!("page: {text}"));
}

/// Turns WebKit's mock capture devices on or off in the main window: a
/// display request that WebKit's own path would show the system picker for
/// is then answered with a mock screen, and the microphone and camera with
/// mock devices. Everything before that choice (which documents have
/// `getDisplayMedia`, whether the delegate refuses) is the shell's gate as in
/// a release; only the choice of content is replaced. Test build only.
#[tauri::command]
pub fn probe_mock_capture<R: Runtime>(webview: tauri::Webview<R>, on: bool) -> Result<(), String> {
    use objc2::{
        msg_send,
        runtime::{AnyObject, Bool},
        sel,
    };
    let main = webview
        .app_handle()
        .get_webview_window("main")
        .ok_or("no main window")?;
    main.with_webview(move |platform| {
        // SAFETY: the main window's WKWebView, on the main thread.
        let answer = unsafe {
            let view = platform.inner() as *mut AnyObject;
            let configuration: *mut AnyObject = msg_send![&*view, configuration];
            let preferences: *mut AnyObject = msg_send![&*configuration, preferences];
            let known: Bool =
                msg_send![&*preferences, respondsToSelector: sel!(_setMockCaptureDevicesEnabled:)];
            if known.as_bool() {
                let () = msg_send![&*preferences, _setMockCaptureDevicesEnabled: Bool::new(on)];
                "set"
            } else {
                "this WebKit has no mock capture devices"
            }
        };
        note(&format!(
            "mock capture devices {}: {answer}",
            if on { "on" } else { "off" }
        ));
    })
    .map_err(|err| err.to_string())
}

/// Gives the documents a window makes from now on `getDisplayMedia`, or not,
/// whatever the gate says: to show that a window's delegate refuses display
/// capture even where a document has it. Test build only.
#[tauri::command]
pub fn probe_screen_pref<R: Runtime>(
    webview: tauri::Webview<R>,
    label: String,
    on: bool,
) -> Result<(), String> {
    let window = webview
        .app_handle()
        .get_webview_window(&label)
        .ok_or("no such window")?;
    window
        .with_webview(move |platform| {
            // SAFETY: that window's WKWebView, on the main thread.
            let result =
                unsafe { crate::wkwebview_capture::set_screen_capture(platform.inner(), on) };
            note(&format!(
                "probe: {label} window getDisplayMedia forced {on}: {result:?}"
            ));
        })
        .map_err(|err| err.to_string())
}

/// A value of WebKit's bundle.
fn webkit_version() -> String {
    use objc2::{class, msg_send, runtime::AnyObject};
    // SAFETY: NSBundle and NSString calls on objects that exist or are nil.
    unsafe {
        let make = |text: &std::ffi::CStr| -> *mut AnyObject {
            msg_send![class!(NSString), stringWithUTF8String: text.as_ptr()]
        };
        let bundle: *mut AnyObject =
            msg_send![class!(NSBundle), bundleWithIdentifier: make(c"com.apple.WebKit")];
        let Some(bundle) = bundle.as_ref() else {
            return "unknown".to_owned();
        };
        let read = |key: &std::ffi::CStr| -> String {
            let value: *mut AnyObject = msg_send![bundle, objectForInfoDictionaryKey: make(key)];
            match value.as_ref() {
                Some(value) => {
                    let utf8: *const std::ffi::c_char = msg_send![value, UTF8String];
                    if utf8.is_null() {
                        String::new()
                    } else {
                        std::ffi::CStr::from_ptr(utf8)
                            .to_string_lossy()
                            .into_owned()
                    }
                }
                None => String::new(),
            }
        };
        format!(
            "{} ({})",
            read(c"CFBundleShortVersionString"),
            read(c"CFBundleVersion")
        )
    }
}

fn macos_version() -> String {
    std::process::Command::new("/usr/bin/sw_vers")
        .output()
        .ok()
        .map(|out| {
            String::from_utf8_lossy(&out.stdout)
                .lines()
                .filter(|line| {
                    line.starts_with("ProductVersion") || line.starts_with("BuildVersion")
                })
                .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_else(|| "unknown".to_owned())
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("capture-probe")
        .js_init_script(SCRIPT.to_owned())
        .setup(|app, _| {
            let dir = dirs::home_dir()
                .map(|home| home.join("Library/Logs").join(&app.config().identifier));
            if let Some(dir) = &dir {
                let _ = fs::create_dir_all(dir);
                probe().file = Some(dir.join("capture-probe.txt"));
            }
            note(&format!(
                "---- start: macOS {}, WebKit {}, app {} {}",
                macos_version(),
                webkit_version(),
                app.config().identifier,
                app.package_info().version
            ));
            crate::wkwebview_capture::observe(note);
            // Scripts left beside the file are run in the main window.
            if let Some(dir) = dir {
                let app = app.clone();
                std::thread::spawn(move || loop {
                    std::thread::sleep(Duration::from_millis(500));
                    let script = dir.join("probe-run.js");
                    let Ok(text) = fs::read_to_string(&script) else {
                        continue;
                    };
                    let _ = fs::remove_file(&script);
                    match app.get_webview_window("main") {
                        Some(main) => {
                            note("ran probe-run.js");
                            let _ = main.eval(text);
                        }
                        None => note("probe-run.js: no main window"),
                    }
                });
            }
            // In the private window (single sign-on, a homeserver's step), whose
            // page cannot call the app: a script left as `probe-sso.js` is run there
            // and what it evaluates to is written down.
            if let Some(dir) = dirs::home_dir()
                .map(|home| home.join("Library/Logs").join(&app.config().identifier))
            {
                let app = app.clone();
                std::thread::spawn(move || loop {
                    std::thread::sleep(Duration::from_millis(500));
                    let script = dir.join("probe-sso.js");
                    let Ok(text) = fs::read_to_string(&script) else {
                        continue;
                    };
                    let _ = fs::remove_file(&script);
                    match app.get_webview_window("sso") {
                        Some(window) => {
                            note("ran probe-sso.js in the private window");
                            let _ = window.eval_with_callback(text, |value| {
                                note(&format!("private window: {value}"));
                            });
                        }
                        None => note("probe-sso.js: no private window"),
                    }
                });
            }
            Ok(())
        })
        .build()
}
