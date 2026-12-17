//! What the user sees of an update on Windows, from the download to the new
//! version's start: one small window of Dirac's own (the logo, a line of
//! text, a progress bar), never a window of the installer.
//!
//! The app starts this program when the user chooses Install, waits for
//! `ready` (sent once the window is up and `dirac-update.lock` is held), and
//! tells it on its standard input how the download goes (`got <bytes> <total>`),
//! to step aside while the app asks a question (`hide`, `show`), to end
//! (`end`), or to install (`install <installer>`). On `install` it verifies
//! the registered install folder, copies `Dirac.exe` to `Dirac.exe.prev`,
//! registers and flushes `RunOnce` (`--repair`), and starts the installer: it
//! answers `started` once the installer runs (and the app then ends), `passive`
//! if safe recovery cannot be prepared (and the app runs the updater's passive
//! install), or `failed <code>` when the installer could not be started.
//!
//! Before launching the installer it moves itself aside to `dirac-update.old.exe`
//! and copies itself back to `dirac-update.exe`, so the installer can write the
//! new `dirac-update.exe` while `dirac-update.old.exe` stays intact for recovery.
//!
//! Once the installer runs, this program alone answers for what follows:
//! - the installer ends with exit 0 and `NSIS_HOOK_POSTINSTALL` wrote
//!   `dirac-update.done`: waits for the new app's `Local\Dirac-started` event
//!   (or 60 s of it running), then removes the backup, mark, and `RunOnce`;
//! - the installer fails, times out, leaves no completion mark, or the new app
//!   does not start: replaces `Dirac.exe` from `Dirac.exe.prev` in one step
//!   (`MoveFileExW`), starts the old app with `--update-failed`, and keeps
//!   `RunOnce` if replacement fails;
//! - `--repair` (from `RunOnce` after a power cut or killed helper): cleans up
//!   if `dirac-update.done` confirms completion, or replaces `Dirac.exe` from
//!   `Dirac.exe.prev` in one step if not, keeping `RunOnce` on failure.
//!
//! The window never ends its waiting without an end: every wait has a limit.

#![cfg_attr(windows, windows_subsystem = "windows")]

mod logic {
    /// Documented maximum length (in UTF-16 code units) of a RunOnce value.
    pub(crate) const RUN_ONCE_MAX_UTF16: usize = 260;

    /// Builds `"<repair_exe>" --repair` if it fits within Windows' RunOnce limit.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub(crate) fn repair_command(repair_exe: &str) -> Option<String> {
        if repair_exe.is_empty() || repair_exe.contains('"') {
            return None;
        }
        let cmd = format!("\"{repair_exe}\" --repair");
        (cmd.encode_utf16().count() <= RUN_ONCE_MAX_UTF16).then_some(cmd)
    }

    /// Normalizes a Windows directory path for case-insensitive equality.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub(crate) fn normalize_windows_dir(raw: &str) -> String {
        let trimmed = raw.trim().trim_matches('"').trim();
        let without_verbatim = trimmed.strip_prefix(r"\\?\").unwrap_or(trimmed);
        let slashes = without_verbatim.replace('/', "\\");
        let stripped = if slashes.len() > 3 {
            slashes.trim_end_matches('\\')
        } else {
            slashes.as_str()
        };
        stripped.to_lowercase()
    }

    #[cfg_attr(not(windows), allow(dead_code))]
    pub(crate) fn same_install_dir(registered: &str, app_dir: &str) -> bool {
        let a = normalize_windows_dir(registered);
        let b = normalize_windows_dir(app_dir);
        !a.is_empty() && a == b
    }

    /// Whether the `dirac-update.done` file confirms a complete installation of
    /// `installed_version` (and `expected_version` when known).
    #[cfg_attr(not(windows), allow(dead_code))]
    pub(crate) fn mark_matches_text(
        mark: &str,
        installed_version: Option<&str>,
        expected_version: Option<&str>,
    ) -> bool {
        let done = mark.trim();
        if done.is_empty() {
            return false;
        }
        if let Some(expected) = expected_version {
            if done != expected {
                return false;
            }
        }
        installed_version == Some(done)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn repair_command_respects_260_utf16_limit() {
            let ok = repair_command(r"C:\Users\Alice\AppData\Local\Dirac\dirac-update.old.exe");
            assert_eq!(
                ok.as_deref(),
                Some(r#""C:\Users\Alice\AppData\Local\Dirac\dirac-update.old.exe" --repair"#)
            );
            // Overhead is 11 code units (`"" --repair`): 249 ASCII chars -> 260 (accepted).
            let exact = "a".repeat(249);
            assert!(repair_command(&exact).is_some());
            // 250 ASCII chars -> 261 (refused).
            let too_long = "a".repeat(250);
            assert!(repair_command(&too_long).is_none());
            // A non-BMP character takes 2 UTF-16 code units: 248 ASCII + 1 emoji -> 261 (refused).
            let surrogate = format!("{}😀", "a".repeat(248));
            assert_eq!(surrogate.chars().count(), 249);
            assert!(repair_command(&surrogate).is_none());
            // Quotes in path are refused.
            assert!(repair_command(r#"C:\bad"dir\dirac-update.old.exe"#).is_none());
        }

        #[test]
        fn same_install_dir_handles_quotes_slashes_verbatim_and_case() {
            assert!(same_install_dir(
                r#""C:\Users\Admin\AppData\Local\Dirac""#,
                r"\\?\c:\users\admin\appdata\local\dirac\"
            ));
            assert!(same_install_dir(
                r#""C:\Users\Admin\AppData\Local\Dirac café\""#,
                r"C:/Users/Admin/AppData/Local/Dirac CAFÉ"
            ));
            assert!(!same_install_dir(
                r#""C:\Users\Admin\AppData\Local\Dirac""#,
                r"C:\vm\copy2"
            ));
            assert!(!same_install_dir("", ""));
        }

        #[test]
        fn mark_matches_text_requires_non_empty_matching_version() {
            assert!(mark_matches_text("2.0.1\r\n", Some("2.0.1"), Some("2.0.1")));
            assert!(mark_matches_text("2.0.1", Some("2.0.1"), None));
            assert!(!mark_matches_text("", Some("2.0.1"), None));
            assert!(!mark_matches_text("   ", Some("2.0.1"), Some("2.0.1")));
            assert!(!mark_matches_text("2.0.0", Some("2.0.1"), Some("2.0.1")));
            assert!(!mark_matches_text("2.0.1", Some("2.0.0"), None));
            assert!(!mark_matches_text("2.0.1", None, None));
        }
    }
}

#[cfg(not(windows))]
fn main() {}

#[cfg(windows)]
fn main() {
    win::main();
}

#[cfg(windows)]
mod win {
    use std::{
        io::{BufRead, Write},
        mem::size_of,
        path::{Path, PathBuf},
        sync::{
            atomic::{AtomicIsize, Ordering},
            Mutex,
        },
        time::{Duration, Instant},
    };

    use windows::{
        core::{w, Interface, PCWSTR},
        Win32::{
            Foundation::{
                CloseHandle, COLORREF, HANDLE, HWND, LPARAM, LRESULT, POINT, RECT, WAIT_OBJECT_0,
                WPARAM,
            },
            Graphics::{
                Direct2D::{
                    Common::{
                        ID2D1SimplifiedGeometrySink, D2D1_ALPHA_MODE_UNKNOWN, D2D1_COLOR_F,
                        D2D1_PIXEL_FORMAT, D2D_RECT_F, D2D_SIZE_U,
                    },
                    D2D1CreateFactory, ID2D1Factory, ID2D1Geometry, ID2D1HwndRenderTarget,
                    D2D1_COMBINE_MODE_EXCLUDE, D2D1_DRAW_TEXT_OPTIONS_NONE, D2D1_ELLIPSE,
                    D2D1_FACTORY_TYPE_SINGLE_THREADED, D2D1_HWND_RENDER_TARGET_PROPERTIES,
                    D2D1_PRESENT_OPTIONS_NONE, D2D1_RENDER_TARGET_PROPERTIES, D2D1_ROUNDED_RECT,
                },
                DirectWrite::{
                    DWriteCreateFactory, IDWriteFactory, IDWriteTextFormat,
                    DWRITE_FACTORY_TYPE_SHARED, DWRITE_FONT_STRETCH_NORMAL,
                    DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_WEIGHT_SEMI_BOLD,
                    DWRITE_MEASURING_MODE_NATURAL, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
                    DWRITE_TEXT_ALIGNMENT_CENTER,
                },
                Dwm::{
                    DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE,
                    DWMWA_WINDOW_CORNER_PREFERENCE,
                },
                Gdi::{
                    BeginPaint, CreateSolidBrush, EndPaint, GetMonitorInfoW, InvalidateRect,
                    MonitorFromPoint, MonitorFromWindow, UpdateWindow, MONITORINFO,
                    MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTOPRIMARY, PAINTSTRUCT,
                },
            },
            Storage::FileSystem::{
                CreateFileW, MoveFileExW, DELETE, FILE_FLAG_DELETE_ON_CLOSE, FILE_GENERIC_WRITE,
                FILE_SHARE_MODE, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, OPEN_ALWAYS,
            },
            System::{
                Diagnostics::ToolHelp::{
                    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
                    TH32CS_SNAPPROCESS,
                },
                LibraryLoader::GetModuleHandleW,
                Registry::{
                    RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegFlushKey, RegOpenKeyExW,
                    RegQueryValueExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE,
                    KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ, REG_VALUE_TYPE,
                },
                Shutdown::{ShutdownBlockReasonCreate, ShutdownBlockReasonDestroy},
                Threading::{
                    CreateEventW, CreateProcessW, GetExitCodeProcess, OpenProcess,
                    QueryFullProcessImageNameW, ResetEvent, TerminateProcess, WaitForSingleObject,
                    INFINITE, PROCESS_INFORMATION, PROCESS_NAME_WIN32,
                    PROCESS_QUERY_LIMITED_INFORMATION, STARTUPINFOW,
                },
            },
            UI::{
                HiDpi::{
                    GetDpiForWindow, SetProcessDpiAwarenessContext,
                    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
                },
                Shell::{
                    ExtractIconExW, ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS,
                    SHELLEXECUTEINFOW,
                },
                WindowsAndMessaging::{
                    AllowSetForegroundWindow, CreateWindowExW, DefWindowProcW, DestroyWindow,
                    DispatchMessageW, EnumWindows, GetClientRect, GetMessageW, GetWindowLongPtrW,
                    GetWindowThreadProcessId, IsWindowVisible, KillTimer, LoadCursorW,
                    PostMessageW, PostQuitMessage, RegisterClassExW, SetCursor,
                    SetForegroundWindow, SetTimer, SetWindowLongPtrW, SetWindowPos, ShowWindow,
                    TranslateMessage, ASFW_ANY, CS_DROPSHADOW, CS_HREDRAW, CS_VREDRAW, GWL_STYLE,
                    HICON, HTCAPTION, HTCLIENT, HWND_TOP, IDC_ARROW, MSG, SWP_FRAMECHANGED,
                    SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE, SW_SHOW, SW_SHOWNORMAL, WM_APP,
                    WM_CHAR, WM_CLOSE, WM_DESTROY, WM_DPICHANGED, WM_ERASEBKGND, WM_LBUTTONUP,
                    WM_NCCALCSIZE, WM_NCHITTEST, WM_PAINT, WM_QUERYENDSESSION, WM_SETCURSOR,
                    WM_SIZE, WM_TIMER, WNDCLASSEXW, WS_CAPTION, WS_EX_APPWINDOW, WS_MINIMIZEBOX,
                    WS_POPUP, WS_SYSMENU,
                },
            },
        },
    };

    use super::logic;

    /// The window's size in device-independent pixels.
    const WIDTH: f32 = 300.0;
    const HEIGHT: f32 = 300.0;
    /// How long the installer may take before it is taken as failed.
    const INSTALL_PATIENCE: Duration = Duration::from_secs(10 * 60);
    /// How long the app's start is waited on before retrying or giving up.
    const START_PATIENCE: Duration = Duration::from_secs(20);
    /// Fallback confirmation time when the new app stays running without
    /// signaling `Local\Dirac-started`.
    const RUNNING_CONFIRM: Duration = Duration::from_secs(60);
    /// Told to the app that is started after a failed installation.
    const UPDATE_FAILED: &str = "--update-failed";
    const PROGRAM: &str = "dirac-update.exe";
    const OLD_PROGRAM: &str = "dirac-update.old.exe";
    const LEGACY_OLD_PROGRAM: &str = "dirac-update.exe.old";
    const LOCK_FILE: &str = "dirac-update.lock";
    const DONE_FILE: &str = "dirac-update.done";
    const STARTED_EVENT: PCWSTR = w!("Local\\Dirac-started");
    const UNINSTALL_KEY: PCWSTR =
        w!("Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Dirac");
    const INSTALL_LOCATION: PCWSTR = w!("InstallLocation");
    /// Prefixed with `!` so Windows removes the RunOnce value only after the
    /// repair command exits, surviving a power cut during repair.
    const REPAIR: PCWSTR = w!("!Dirac update");
    const REPAIR_RETRY: PCWSTR = w!("!Dirac update retry");
    const LEGACY_REPAIR: PCWSTR = w!("Dirac update");
    const RUN_ONCE: PCWSTR = w!("Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce");

    /// Repaint, from another thread.
    const WM_CHANGED: u32 = WM_APP + 1;
    const ANIMATION: usize = 1;

    struct InstallLock(HANDLE);

    impl InstallLock {
        fn acquire(folder: &Path) -> Option<Self> {
            let path = wide(&folder.join(LOCK_FILE).to_string_lossy());
            let handle = unsafe {
                CreateFileW(
                    PCWSTR(path.as_ptr()),
                    FILE_GENERIC_WRITE.0 | DELETE.0,
                    FILE_SHARE_MODE(0),
                    None,
                    OPEN_ALWAYS,
                    FILE_FLAG_DELETE_ON_CLOSE,
                    None,
                )
            }
            .ok()?;
            Some(Self(handle))
        }
    }

    // SAFETY: the handle is only closed, once, by whoever owns the lock.
    unsafe impl Send for InstallLock {}

    /// The lock this window holds, given up (and its file deleted) before
    /// `RunOnce` is forgotten: a power cut after that leaves nothing behind,
    /// and one before it leaves `RunOnce`, whose `--repair` takes the lock
    /// again and removes it.
    static LOCK: Mutex<Option<InstallLock>> = Mutex::new(None);

    fn release_lock() {
        if let Ok(mut lock) = LOCK.lock() {
            lock.take();
        }
    }

    impl Drop for InstallLock {
        fn drop(&mut self) {
            let _ = unsafe { CloseHandle(self.0) };
        }
    }

    #[derive(Clone, PartialEq)]
    enum Stage {
        /// The download; the share of it done when the size is known.
        Downloading(Option<f32>),
        Installing,
        Starting,
        /// Nothing came: says why, with a button that closes the window.
        Failed(String),
    }

    struct Shared {
        stage: Stage,
        visible: bool,
        installing: bool,
    }

    static SHARED: Mutex<Shared> = Mutex::new(Shared {
        stage: Stage::Downloading(None),
        visible: true,
        installing: false,
    });
    static WINDOW: AtomicIsize = AtomicIsize::new(0);

    struct Options {
        dark: bool,
        repair: bool,
        version: String,
        app: PathBuf,
        /// The app's window (left, top, right, bottom), to stand in the
        /// middle of; the screen's middle without one.
        near: Option<RECT>,
    }

    fn options() -> Options {
        let mut options = Options {
            dark: false,
            repair: false,
            version: String::new(),
            app: std::env::current_exe()
                .ok()
                .and_then(|me| Some(me.parent()?.join("Dirac.exe")))
                .unwrap_or_default(),
            near: None,
        };
        let mut args = std::env::args().skip(1);
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--dark" => options.dark = true,
                "--repair" => options.repair = true,
                "--version" => options.version = args.next().unwrap_or_default(),
                "--app" => {
                    if let Some(app) = args.next() {
                        options.app = PathBuf::from(app);
                    }
                }
                "--near" => {
                    let numbers: Vec<i32> = args
                        .next()
                        .unwrap_or_default()
                        .split(',')
                        .filter_map(|n| n.parse().ok())
                        .collect();
                    if let [left, top, right, bottom] = numbers[..] {
                        options.near = Some(RECT {
                            left,
                            top,
                            right,
                            bottom,
                        });
                    }
                }
                _ => {}
            }
        }
        options
    }

    fn set(change: impl FnOnce(&mut Shared)) {
        if let Ok(mut shared) = SHARED.lock() {
            change(&mut shared);
        }
        let window = WINDOW.load(Ordering::SeqCst);
        if window != 0 {
            let _ =
                unsafe { PostMessageW(Some(HWND(window as _)), WM_CHANGED, WPARAM(0), LPARAM(0)) };
        }
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(Some(0)).collect()
    }

    /// Test-only deterministic pause hook (never compiled in release builds).
    #[cfg(feature = "update-test")]
    fn test_pause(stage: &str) {
        if std::env::var("DIRAC_TEST_UPDATE_PAUSE_AT").ok().as_deref() == Some(stage) {
            if let Ok(marker) = std::env::var("DIRAC_TEST_UPDATE_PAUSE_FILE") {
                let _ = std::fs::write(&marker, stage);
            }
            let secs = std::env::var("DIRAC_TEST_UPDATE_PAUSE_SECS")
                .ok()
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(20);
            std::thread::sleep(Duration::from_secs(secs));
        }
    }

    #[cfg(not(feature = "update-test"))]
    fn test_pause(_stage: &str) {}

    /// Test-only deterministic pause hook inside `--repair` (RunOnce does not
    /// inherit app environment variables, so a flag file in the install dir is
    /// used; never compiled in release builds).
    #[cfg(feature = "update-test")]
    fn test_pause_repair(dir: &Path) {
        let flag = dir.join(".dirac-test-pause-repair");
        if flag.is_file() {
            let _ = std::fs::remove_file(&flag);
            if let Ok(mut file) = std::fs::File::create(dir.join(".dirac-test-paused-repair")) {
                let _ = file.write_all(b"paused");
                let _ = file.sync_all();
            }
            std::thread::sleep(Duration::from_secs(30));
        }
    }

    #[cfg(not(feature = "update-test"))]
    fn test_pause_repair(_dir: &Path) {}

    pub fn main() {
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let options = options();
        if options.repair {
            repair(&options.app);
            return;
        }
        let Some(lock) = options.app.parent().and_then(InstallLock::acquire) else {
            return;
        };
        if let Ok(mut held) = LOCK.lock() {
            *held = Some(lock);
        }
        let Some(painter) = Painter::new(options.dark) else {
            return;
        };
        PAINTER.with(|slot| *slot.borrow_mut() = Some(painter));
        VERSION.with(|slot| *slot.borrow_mut() = options.version.clone());
        if show(&options).is_none() {
            return;
        }
        let app = options.app.clone();
        let version = options.version.clone();
        std::thread::spawn(move || follow(&app, &version));
        answer("ready");
        let mut message = MSG::default();
        loop {
            let got = unsafe { GetMessageW(&mut message, None, 0, 0) }.0;
            if got <= 0 {
                break;
            }
            let _ = unsafe { TranslateMessage(&message) };
            unsafe { DispatchMessageW(&message) };
        }
    }

    /// Runs from `RunOnce` after an interrupted update. If the installer wrote
    /// its completion mark (`dirac-update.done`) matching the installed app,
    /// only cleans up; otherwise puts `Dirac.exe.prev` back in one step and
    /// keeps `RunOnce` if replacement fails.
    fn repair(app: &Path) {
        let Some(dir) = app.parent() else {
            return;
        };
        let lock = {
            let began = Instant::now();
            loop {
                if let Some(lock) = InstallLock::acquire(dir) {
                    break Some(lock);
                }
                if began.elapsed() >= Duration::from_secs(5) {
                    break None;
                }
                std::thread::sleep(Duration::from_millis(200));
            }
        };
        let Some(lock) = lock else {
            keep_repair_for_next_logon(dir);
            return;
        };
        test_pause_repair(dir);
        if mark_matches(app, None) {
            let _ = std::fs::remove_file(aside_path(app));
            let _ = std::fs::remove_file(done_path(app));
            drop(lock);
            forget_repair();
            return;
        }
        let _ = std::fs::remove_file(done_path(app));
        let aside = aside_path(app);
        if aside.is_file() {
            if put_back(app) {
                restore_helper(dir);
                drop(lock);
                forget_repair();
            } else {
                keep_repair_for_next_logon(dir);
            }
        } else {
            drop(lock);
            forget_repair();
        }
    }

    /// The app's words, then the installer; on another thread than the
    /// window.
    fn follow(app: &Path, version: &str) {
        let stdin = std::io::stdin();
        let mut lines = stdin.lock().lines();
        let path = loop {
            let Some(Ok(line)) = lines.next() else {
                // The app ended without a word: so does this.
                quit();
                return;
            };
            let mut words = line.splitn(2, ' ');
            match (words.next().unwrap_or(""), words.next()) {
                ("got", Some(rest)) => {
                    let mut numbers = rest.split(' ').map(|n| n.parse::<u64>().ok());
                    let (done, total) = (numbers.next().flatten(), numbers.next().flatten());
                    let share = match (done, total) {
                        (Some(done), Some(total)) if total > 0 => {
                            Some((done as f32 / total as f32).clamp(0.0, 1.0))
                        }
                        _ => None,
                    };
                    set(|shared| shared.stage = Stage::Downloading(share));
                }
                ("hide", _) => set(|shared| shared.visible = false),
                ("show", _) => set(|shared| shared.visible = true),
                ("install", Some(path)) => {
                    set(|shared| {
                        shared.stage = Stage::Installing;
                        shared.visible = true;
                        shared.installing = true;
                    });
                    if !prepare(app) {
                        set(|shared| shared.installing = false);
                        answer("passive");
                        quit();
                        return;
                    }
                    // Tell the app to exit FIRST, then wait until it has
                    // actually exited before launching NSIS. Otherwise NSIS's
                    // Restart Manager check (`CheckIfAppIsRunning`) races with
                    // the exiting app's WebView2 teardown and aborts the install.
                    answer("started");
                    break PathBuf::from(path);
                }
                ("end", _) => {
                    quit();
                    return;
                }
                _ => {}
            }
        };
        // Wait for the parent app to close stdin and exit so NSIS never races
        // with the exiting app holding `Dirac.exe`.
        while lines.next().is_some() {}
        drop(lines);
        let began = Instant::now();
        while app_running(app) && began.elapsed() < Duration::from_secs(10) {
            std::thread::sleep(Duration::from_millis(50));
        }
        let started_event = create_started_event();
        let ended = match run_installer(&path) {
            Ok(process) => wait_for(process, INSTALL_PATIENCE),
            Err(_) => None,
        };
        // The installer and its folder are left to nobody else.
        let _ = std::fs::remove_file(&path);
        if let Some(folder) = path.parent() {
            let _ = std::fs::remove_dir(folder);
        }
        // Whatever starts the app next may come to the front.
        let _ = unsafe { AllowSetForegroundWindow(ASFW_ANY) };
        set(|shared| shared.stage = Stage::Starting);

        let mark_ok = ended == Some(0) && mark_matches(app, Some(version));
        if mark_ok {
            test_pause("after-mark");
            if wait_for_new_app(app, started_event) {
                test_pause("before-cleanup");
                let _ = std::fs::remove_file(aside_path(app));
                let _ = std::fs::remove_file(done_path(app));
                release_lock();
                forget_repair();
                test_pause("after-cleanup");
                set(|shared| shared.installing = false);
                if let Some(event) = started_event {
                    let _ = unsafe { CloseHandle(event) };
                }
                return quit();
            }
        }

        // Either the installer did not complete (no valid mark) or the new app
        // failed to start: remove any stale mark and roll back to the backup.
        let _ = std::fs::remove_file(done_path(app));
        let restored = put_back(app);
        if restored {
            if let Some(dir) = app.parent() {
                restore_helper(dir);
            }
            release_lock();
            forget_repair();
            set(|shared| shared.installing = false);
            if let Some(event) = started_event {
                let _ = unsafe { ResetEvent(event) };
            }
            start(app, Some(UPDATE_FAILED));
            let up = wait_for_started_or_window(app, started_event, START_PATIENCE);
            if let Some(event) = started_event {
                let _ = unsafe { CloseHandle(event) };
            }
            if up {
                return quit();
            }
            set(|shared| {
                shared.visible = true;
                shared.stage = Stage::Failed(
                    "Dirac could not be updated, and does not start. Download it again from dirac.chat."
                        .to_owned(),
                );
            });
        } else {
            // Rollback failed: keep `Dirac.exe.prev` and `RunOnce` so the next
            // sign-in retries repair.
            set(|shared| shared.installing = false);
            if let Some(event) = started_event {
                let _ = unsafe { CloseHandle(event) };
            }
            set(|shared| {
                shared.visible = true;
                shared.stage = Stage::Failed(
                    "Dirac could not be updated or restored right now. Restart Windows to restore it, or download it from dirac.chat."
                        .to_owned(),
                );
            });
        }
    }

    /// The product version of the program at `path`, as its installer wrote
    /// it ("2.0.1", "2.0.0-alpha.8").
    fn installed_version(path: &Path) -> Option<String> {
        use windows::Win32::Storage::FileSystem::{
            GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
        };
        let file = wide(&path.to_string_lossy());
        let size = unsafe { GetFileVersionInfoSizeW(PCWSTR(file.as_ptr()), None) };
        if size == 0 {
            return None;
        }
        let mut data = vec![0u8; size as usize];
        unsafe { GetFileVersionInfoW(PCWSTR(file.as_ptr()), None, size, data.as_mut_ptr() as _) }
            .ok()?;
        let mut at = std::ptr::null_mut();
        let mut length = 0u32;
        unsafe {
            VerQueryValueW(
                data.as_ptr() as _,
                w!("\\VarFileInfo\\Translation"),
                &mut at,
                &mut length,
            )
        }
        .as_bool()
        .then_some(())?;
        if length < 4 {
            return None;
        }
        let (language, page) = unsafe { (*(at as *const u16), *(at as *const u16).add(1)) };
        let key = wide(&format!(
            "\\StringFileInfo\\{language:04x}{page:04x}\\ProductVersion"
        ));
        unsafe {
            VerQueryValueW(
                data.as_ptr() as _,
                PCWSTR(key.as_ptr()),
                &mut at,
                &mut length,
            )
        }
        .as_bool()
        .then_some(())?;
        let text = unsafe { std::slice::from_raw_parts(at as *const u16, length as usize) };
        let text = String::from_utf16_lossy(text);
        Some(text.trim_end_matches('\0').trim().to_owned())
    }

    fn answer(word: &str) {
        let mut stdout = std::io::stdout();
        let _ = writeln!(stdout, "{word}");
        let _ = stdout.flush();
    }

    fn quit() {
        let window = WINDOW.load(Ordering::SeqCst);
        if window == 0 {
            std::process::exit(0);
        }
        let _ = unsafe { PostMessageW(Some(HWND(window as _)), WM_CHANGED, WPARAM(1), LPARAM(0)) };
    }

    /// Runs the installer, silently, as an update that starts the app again
    /// once done. The error code when it does not run.
    fn run_installer(path: &Path) -> Result<HANDLE, u32> {
        let file = wide(&path.to_string_lossy());
        // `/NCRC`: without it, NSIS shows a window of its own ("verifying
        // installer") while it checks itself, when that takes a while. The
        // app checked the whole file against the publisher's signature
        // before handing it over, which is the stronger check.
        let parameters = wide("/S /NCRC /UPDATE /R");
        let window = WINDOW.load(Ordering::SeqCst);
        let mut info = SHELLEXECUTEINFOW {
            cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
            hwnd: HWND(window as _),
            lpVerb: w!("open"),
            lpFile: PCWSTR(file.as_ptr()),
            lpParameters: PCWSTR(parameters.as_ptr()),
            nShow: SW_SHOWNORMAL.0,
            ..Default::default()
        };
        match unsafe { ShellExecuteExW(&mut info) } {
            Ok(()) if !info.hProcess.is_invalid() => Ok(info.hProcess),
            Ok(()) => Err(0),
            Err(error) => Err(error.code().0 as u32 & 0xffff),
        }
    }

    /// Where the app's backup waits while the installer writes the new one.
    fn aside_path(app: &Path) -> PathBuf {
        let mut name = app.file_name().unwrap_or_default().to_owned();
        name.push(".prev");
        app.with_file_name(name)
    }

    fn done_path(app: &Path) -> PathBuf {
        app.with_file_name(DONE_FILE)
    }

    fn mark_matches(app: &Path, expected_version: Option<&str>) -> bool {
        let Ok(text) = std::fs::read_to_string(done_path(app)) else {
            return false;
        };
        let installed = installed_version(app);
        logic::mark_matches_text(&text, installed.as_deref(), expected_version)
    }

    fn read_registry_sz(subkey: PCWSTR, value: PCWSTR) -> Option<String> {
        let mut key = HKEY::default();
        unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, subkey, None, KEY_QUERY_VALUE, &mut key) }
            .ok()
            .ok()?;
        let mut kind = REG_VALUE_TYPE::default();
        let mut bytes = 0u32;
        let query =
            unsafe { RegQueryValueExW(key, value, None, Some(&mut kind), None, Some(&mut bytes)) };
        if query.is_err() || kind != REG_SZ || bytes < 2 {
            let _ = unsafe { RegCloseKey(key) };
            return None;
        }
        let mut buf = vec![0u16; (bytes as usize).div_ceil(2)];
        let query = unsafe {
            RegQueryValueExW(
                key,
                value,
                None,
                Some(&mut kind),
                Some(buf.as_mut_ptr().cast::<u8>()),
                Some(&mut bytes),
            )
        };
        let _ = unsafe { RegCloseKey(key) };
        if query.is_err() || kind != REG_SZ {
            return None;
        }
        let len = (bytes as usize / 2).min(buf.len());
        let text = String::from_utf16_lossy(&buf[..len]);
        Some(text.trim_end_matches('\0').to_owned())
    }

    fn canonical_or_raw(raw: &str) -> String {
        let trimmed = raw.trim().trim_matches('"').trim();
        std::fs::canonicalize(trimmed)
            .ok()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| trimmed.to_owned())
    }

    /// Whether `app_dir` matches the registered HKCU Uninstall `InstallLocation`.
    fn is_registered_install(app_dir: &Path) -> bool {
        let Some(registered) = read_registry_sz(UNINSTALL_KEY, INSTALL_LOCATION) else {
            return false;
        };
        let registered = canonical_or_raw(&registered);
        let current = canonical_or_raw(&app_dir.to_string_lossy());
        logic::same_install_dir(&registered, &current)
    }

    fn copy_and_sync(from: &Path, to: &Path) -> std::io::Result<()> {
        std::fs::copy(from, to)?;
        let file = std::fs::OpenOptions::new().write(true).open(to)?;
        file.sync_all()
    }

    fn remove_if_exists(path: &Path) -> bool {
        match std::fs::remove_file(path) {
            Ok(()) => true,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => true,
            Err(_) => false,
        }
    }

    fn write_repair_value(name: PCWSTR, command: &str, also_delete: &[PCWSTR]) -> bool {
        let mut key = HKEY::default();
        if unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                RUN_ONCE,
                None,
                None,
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE | KEY_QUERY_VALUE,
                None,
                &mut key,
                None,
            )
        }
        .is_err()
        {
            return false;
        }
        let encoded = wide(command);
        let bytes =
            unsafe { std::slice::from_raw_parts(encoded.as_ptr().cast::<u8>(), encoded.len() * 2) };
        let set_ok = unsafe { RegSetValueExW(key, name, None, REG_SZ, Some(bytes)) }.is_ok();
        if set_ok {
            for other in also_delete {
                let _ = unsafe { RegDeleteValueW(key, *other) };
            }
        }
        let flush_ok = set_ok && unsafe { RegFlushKey(key) }.is_ok();
        let _ = unsafe { RegCloseKey(key) };
        flush_ok
    }

    /// Re-registers repair under the alternate RunOnce value name so that when
    /// Windows deletes the `!` value that launched this `--repair` process, the
    /// retry entry survives for the next sign-in.
    fn keep_repair_for_next_logon(dir: &Path) {
        let Some(command) = logic::repair_command(&dir.join(OLD_PROGRAM).to_string_lossy()) else {
            return;
        };
        let target = if read_registry_sz(RUN_ONCE, REPAIR).is_some() {
            REPAIR_RETRY
        } else {
            REPAIR
        };
        let _ = write_repair_value(target, &command, &[]);
    }

    /// Prepares safe recovery before launching the installer:
    /// 1. confirms this folder is the registered install;
    /// 2. verifies the RunOnce repair command fits within 260 UTF-16 chars;
    /// 3. copies `Dirac.exe` -> `Dirac.exe.prev` (flushed, size and version checked);
    /// 4. moves the running helper to `dirac-update.old.exe` and copies it back to
    ///    `dirac-update.exe` so the installer never removes or overwrites the repair binary;
    /// 5. writes and flushes `RunOnce` with `KEY_SET_VALUE | KEY_QUERY_VALUE`.
    ///
    /// On any failure cleans up its backup and returns `false` so the app falls back
    /// to passive installation without leaving `Dirac.exe` touched.
    fn prepare(app: &Path) -> bool {
        test_pause("before-copy");
        let Some(dir) = app.parent() else {
            return false;
        };
        if !is_registered_install(dir) {
            return false;
        }
        let old_helper = dir.join(OLD_PROGRAM);
        let Some(command) = logic::repair_command(&old_helper.to_string_lossy()) else {
            return false;
        };
        if !remove_if_exists(&done_path(app)) {
            return false;
        }
        let aside = aside_path(app);
        if !remove_if_exists(&aside) {
            return false;
        }
        if copy_and_sync(app, &aside).is_err() {
            let _ = std::fs::remove_file(&aside);
            return false;
        }
        let sizes_match = match (std::fs::metadata(app), std::fs::metadata(&aside)) {
            (Ok(a), Ok(b)) => a.len() > 0 && a.len() == b.len(),
            _ => false,
        };
        let versions_match = match (installed_version(app), installed_version(&aside)) {
            (Some(a), Some(b)) => !a.is_empty() && a == b,
            _ => false,
        };
        if !sizes_match || !versions_match {
            let _ = std::fs::remove_file(&aside);
            return false;
        }
        let _ = std::fs::remove_file(dir.join(LEGACY_OLD_PROGRAM));
        if !remove_if_exists(&old_helper) {
            let _ = std::fs::remove_file(&aside);
            return false;
        }
        let helper = dir.join(PROGRAM);
        if std::fs::rename(&helper, &old_helper).is_err() {
            let _ = std::fs::remove_file(&aside);
            return false;
        }
        if copy_and_sync(&old_helper, &helper).is_err() {
            let _ = std::fs::rename(&old_helper, &helper);
            let _ = std::fs::remove_file(&aside);
            return false;
        }
        if !write_repair_value(REPAIR, &command, &[REPAIR_RETRY, LEGACY_REPAIR]) {
            let _ = std::fs::remove_file(&aside);
            forget_repair();
            return false;
        }
        test_pause("after-runonce");
        true
    }

    /// Replaces `app` with `Dirac.exe.prev` in one atomic step (`MoveFileExW`),
    /// never deleting `app` first. Retries briefly for transient locks.
    fn put_back(app: &Path) -> bool {
        let aside = aside_path(app);
        if !aside.is_file() {
            return false;
        }
        let from = wide(&aside.to_string_lossy());
        let to = wide(&app.to_string_lossy());
        let began = Instant::now();
        loop {
            if unsafe {
                MoveFileExW(
                    PCWSTR(from.as_ptr()),
                    PCWSTR(to.as_ptr()),
                    MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
                )
            }
            .is_ok()
            {
                return true;
            }
            if began.elapsed() >= Duration::from_secs(5) {
                return false;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }

    /// Restores `dirac-update.exe` from `dirac-update.old.exe` if an interrupted
    /// installer left it missing or unreadable.
    fn restore_helper(dir: &Path) {
        let helper = dir.join(PROGRAM);
        let old = dir.join(OLD_PROGRAM);
        if (!helper.is_file() || installed_version(&helper).is_none()) && old.is_file() {
            let _ = copy_and_sync(&old, &helper);
        }
    }

    fn forget_repair() {
        let mut key = HKEY::default();
        if unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                RUN_ONCE,
                None,
                KEY_SET_VALUE | KEY_QUERY_VALUE,
                &mut key,
            )
        }
        .is_ok()
        {
            for name in [REPAIR, REPAIR_RETRY, LEGACY_REPAIR] {
                let _ = unsafe { RegDeleteValueW(key, name) };
            }
            let _ = unsafe { RegFlushKey(key) };
            let _ = unsafe { RegCloseKey(key) };
        }
    }

    fn create_started_event() -> Option<HANDLE> {
        let handle = unsafe { CreateEventW(None, true, false, STARTED_EVENT) }.ok()?;
        let _ = unsafe { ResetEvent(handle) };
        Some(handle)
    }

    fn event_signaled(event: Option<HANDLE>, wait_ms: u32) -> bool {
        event.is_some_and(|handle| unsafe { WaitForSingleObject(handle, wait_ms) } == WAIT_OBJECT_0)
    }

    /// The process's exit code, or none when it did not end in time (it is
    /// then ended and awaited until it has actually exited).
    fn wait_for(process: HANDLE, patience: Duration) -> Option<u32> {
        let waited = unsafe { WaitForSingleObject(process, patience.as_millis() as u32) };
        let code = if waited == WAIT_OBJECT_0 {
            let mut code = 0;
            unsafe { GetExitCodeProcess(process, &mut code) }
                .ok()
                .map(|()| code)
        } else {
            let _ = unsafe { TerminateProcess(process, 1) };
            let _ = unsafe { WaitForSingleObject(process, INFINITE) };
            None
        };
        let _ = unsafe { CloseHandle(process) };
        code
    }

    /// Waits for the newly installed app to signal `Local\Dirac-started`, or
    /// to stay running for 60 seconds. Starts the app itself if the installer's
    /// `/R` did not bring it up within `START_PATIENCE`.
    fn wait_for_new_app(app: &Path, started_event: Option<HANDLE>) -> bool {
        let mut retried = false;
        let mut running_since: Option<Instant> = None;
        let mut quiet_since = Instant::now();
        loop {
            if event_signaled(started_event, 200) {
                std::thread::sleep(Duration::from_millis(300));
                return true;
            }
            if app_running(app) {
                let since = *running_since.get_or_insert_with(Instant::now);
                quiet_since = Instant::now();
                if since.elapsed() >= RUNNING_CONFIRM {
                    return true;
                }
            } else {
                running_since = None;
                if quiet_since.elapsed() >= START_PATIENCE {
                    if !retried {
                        retried = true;
                        start(app, None);
                        quiet_since = Instant::now();
                    } else {
                        return false;
                    }
                }
            }
        }
    }

    fn wait_for_started_or_window(
        app: &Path,
        started_event: Option<HANDLE>,
        patience: Duration,
    ) -> bool {
        let began = Instant::now();
        while began.elapsed() < patience {
            if event_signaled(started_event, 150) {
                std::thread::sleep(Duration::from_millis(300));
                return true;
            }
            if app_window(app) {
                std::thread::sleep(Duration::from_millis(400));
                return true;
            }
        }
        false
    }

    fn start(app: &Path, arg: Option<&str>) {
        let mut line = wide(&match arg {
            Some(arg) => format!("\"{}\" {arg}", app.display()),
            None => format!("\"{}\"", app.display()),
        });
        let folder = wide(&app.parent().unwrap_or(app).to_string_lossy());
        let startup = STARTUPINFOW {
            cb: size_of::<STARTUPINFOW>() as u32,
            ..Default::default()
        };
        let mut process = PROCESS_INFORMATION::default();
        let started = unsafe {
            CreateProcessW(
                None,
                Some(windows::core::PWSTR(line.as_mut_ptr())),
                None,
                None,
                false,
                Default::default(),
                None,
                PCWSTR(folder.as_ptr()),
                &startup,
                &mut process,
            )
        };
        if started.is_ok() {
            unsafe {
                let _ = CloseHandle(process.hThread);
                let _ = CloseHandle(process.hProcess);
            }
        }
    }

    fn app_running(app: &Path) -> bool {
        let target_exe = app.file_name().map(|n| n.to_string_lossy().into_owned());
        let target_path = canonical_or_raw(&app.to_string_lossy());
        let Ok(snapshot) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
            return false;
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut found = false;
        let me = std::process::id();
        if unsafe { Process32FirstW(snapshot, &mut entry) }.is_ok() {
            loop {
                if entry.th32ProcessID != me {
                    let end = entry
                        .szExeFile
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(entry.szExeFile.len());
                    let name = String::from_utf16_lossy(&entry.szExeFile[..end]);
                    if target_exe
                        .as_deref()
                        .is_none_or(|exe| name.eq_ignore_ascii_case(exe))
                    {
                        if let Ok(handle) = unsafe {
                            OpenProcess(
                                PROCESS_QUERY_LIMITED_INFORMATION,
                                false,
                                entry.th32ProcessID,
                            )
                        } {
                            let mut buf = [0u16; 1024];
                            let mut length = buf.len() as u32;
                            let named = unsafe {
                                QueryFullProcessImageNameW(
                                    handle,
                                    PROCESS_NAME_WIN32,
                                    windows::core::PWSTR(buf.as_mut_ptr()),
                                    &mut length,
                                )
                            };
                            let _ = unsafe { CloseHandle(handle) };
                            if named.is_ok() {
                                let proc_path = canonical_or_raw(&String::from_utf16_lossy(
                                    &buf[..length as usize],
                                ));
                                if logic::same_install_dir(&proc_path, &target_path) {
                                    found = true;
                                    break;
                                }
                            }
                        }
                    }
                }
                if unsafe { Process32NextW(snapshot, &mut entry) }.is_err() {
                    break;
                }
            }
        }
        let _ = unsafe { CloseHandle(snapshot) };
        found
    }

    fn app_window(app: &Path) -> bool {
        struct Search {
            app: String,
            found: bool,
        }
        unsafe extern "system" fn each(window: HWND, data: LPARAM) -> windows::core::BOOL {
            let search = unsafe { &mut *(data.0 as *mut Search) };
            // The app's main window: shown, of a window's size, titled, and
            // drawn (Windows keeps a window cloaked until it is).
            if !unsafe { IsWindowVisible(window) }.as_bool() {
                return true.into();
            }
            let mut at = RECT::default();
            let _ =
                unsafe { windows::Win32::UI::WindowsAndMessaging::GetWindowRect(window, &mut at) };
            if at.right - at.left < 300 || at.bottom - at.top < 200 {
                return true.into();
            }
            if unsafe { windows::Win32::UI::WindowsAndMessaging::GetWindowTextLengthW(window) } == 0
            {
                return true.into();
            }
            let mut cloaked = 0u32;
            let _ = unsafe {
                windows::Win32::Graphics::Dwm::DwmGetWindowAttribute(
                    window,
                    windows::Win32::Graphics::Dwm::DWMWA_CLOAKED,
                    &mut cloaked as *mut u32 as _,
                    size_of::<u32>() as u32,
                )
            };
            if cloaked != 0 {
                return true.into();
            }
            let mut process = 0;
            unsafe { GetWindowThreadProcessId(window, Some(&mut process)) };
            if process == std::process::id() {
                return true.into();
            }
            let Ok(handle) =
                (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process) })
            else {
                return true.into();
            };
            let mut name = [0u16; 1024];
            let mut length = name.len() as u32;
            let named = unsafe {
                QueryFullProcessImageNameW(
                    handle,
                    PROCESS_NAME_WIN32,
                    windows::core::PWSTR(name.as_mut_ptr()),
                    &mut length,
                )
            };
            let _ = unsafe { CloseHandle(handle) };
            if named.is_ok()
                && String::from_utf16_lossy(&name[..length as usize])
                    .eq_ignore_ascii_case(&search.app)
            {
                search.found = true;
                return false.into();
            }
            true.into()
        }
        let mut search = Search {
            app: app.to_string_lossy().into_owned(),
            found: false,
        };
        let _ = unsafe { EnumWindows(Some(each), LPARAM(&mut search as *mut Search as isize)) };
        search.found
    }

    thread_local! {
        static PAINTER: std::cell::RefCell<Option<Painter>> = const { std::cell::RefCell::new(None) };
        static VERSION: std::cell::RefCell<String> = const { std::cell::RefCell::new(String::new()) };
        static BEGAN: Instant = Instant::now();
        static SHOWN: std::cell::Cell<f32> = const { std::cell::Cell::new(0.0) };
        static ON_SCREEN: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }

    fn show(options: &Options) -> Option<()> {
        let instance = unsafe { GetModuleHandleW(None) }.ok()?;
        let mut small = HICON::default();
        let mut large = HICON::default();
        let app = wide(&options.app.to_string_lossy());
        unsafe {
            ExtractIconExW(
                PCWSTR(app.as_ptr()),
                0,
                Some(&mut large),
                Some(&mut small),
                1,
            );
        }
        let (r, g, b) = if options.dark {
            (0x1c, 0x1c, 0x1c)
        } else {
            (0xf7, 0xf7, 0xf7)
        };
        let class = WNDCLASSEXW {
            cbSize: size_of::<WNDCLASSEXW>() as u32,
            style: CS_HREDRAW | CS_VREDRAW | CS_DROPSHADOW,
            lpfnWndProc: Some(procedure),
            hInstance: instance.into(),
            hIcon: large,
            hIconSm: small,
            hCursor: unsafe { LoadCursorW(None, IDC_ARROW) }.ok()?,
            hbrBackground: unsafe { CreateSolidBrush(COLORREF(r | g << 8 | b << 16)) },
            lpszClassName: w!("DiracUpdate"),
            ..Default::default()
        };
        if unsafe { RegisterClassExW(&class) } == 0 {
            return None;
        }
        // A window with a title for the taskbar and Alt+Tab, whose frame is
        // taken away (WM_NCCALCSIZE): what shows is only what is drawn.
        let window = unsafe {
            CreateWindowExW(
                WS_EX_APPWINDOW,
                w!("DiracUpdate"),
                w!("Dirac"),
                WS_POPUP | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX,
                0,
                0,
                WIDTH as i32,
                HEIGHT as i32,
                None,
                None,
                Some(instance.into()),
                None,
            )
        }
        .ok()?;
        WINDOW.store(window.0 as isize, Ordering::SeqCst);
        unsafe {
            let dark: i32 = options.dark.into();
            let _ = DwmSetWindowAttribute(
                window,
                DWMWA_USE_IMMERSIVE_DARK_MODE,
                &dark as *const i32 as _,
                size_of::<i32>() as u32,
            );
            // Rounded, as Windows 11 draws its own small windows.
            let round: i32 = 2;
            let _ = DwmSetWindowAttribute(
                window,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &round as *const i32 as _,
                size_of::<i32>() as u32,
            );
            let style = GetWindowLongPtrW(window, GWL_STYLE);
            SetWindowLongPtrW(window, GWL_STYLE, style);
            let _ = SetWindowPos(
                window,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED,
            );
        }
        place(window, options.near);
        let _ = unsafe { SetTimer(Some(window), ANIMATION, 16, None) };
        sync_visibility(window);
        let _ = unsafe { UpdateWindow(window) };
        Some(())
    }

    /// In the middle of the app's window, or of the screen, at the screen's
    /// scale.
    fn place(window: HWND, near: Option<RECT>) {
        let monitor = match near {
            Some(near) => unsafe {
                MonitorFromPoint(
                    POINT {
                        x: (near.left + near.right) / 2,
                        y: (near.top + near.bottom) / 2,
                    },
                    MONITOR_DEFAULTTONEAREST,
                )
            },
            None => unsafe { MonitorFromWindow(window, MONITOR_DEFAULTTOPRIMARY) },
        };
        let mut info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        let _ = unsafe { GetMonitorInfoW(monitor, &mut info) };
        let area = near.unwrap_or(info.rcWork);
        // Positioned on that screen first, so that its scale applies.
        let _ = unsafe {
            SetWindowPos(
                window,
                None,
                info.rcWork.left,
                info.rcWork.top,
                0,
                0,
                SWP_NOSIZE | SWP_NOZORDER,
            )
        };
        let scale = unsafe { GetDpiForWindow(window) } as f32 / 96.0;
        let (width, height) = ((WIDTH * scale) as i32, (HEIGHT * scale) as i32);
        let x = (area.left + area.right - width) / 2;
        let y = (area.top + area.bottom - height) / 2;
        let x = x.clamp(
            info.rcWork.left,
            (info.rcWork.right - width).max(info.rcWork.left),
        );
        let y = y.clamp(
            info.rcWork.top,
            (info.rcWork.bottom - height).max(info.rcWork.top),
        );
        let _ = unsafe {
            SetWindowPos(
                window,
                Some(HWND_TOP),
                x,
                y,
                width,
                height,
                Default::default(),
            )
        };
    }

    fn sync_visibility(window: HWND) {
        let visible = SHARED.lock().map(|shared| shared.visible).unwrap_or(true);
        let was = ON_SCREEN.replace(visible);
        if visible && !was {
            unsafe {
                let _ = ShowWindow(window, SW_SHOW);
                let _ = SetForegroundWindow(window);
            }
        } else if !visible && was {
            let _ = unsafe { ShowWindow(window, SW_HIDE) };
        }
    }

    /// Where the Close button is, in device-independent pixels.
    const BUTTON: D2D_RECT_F = D2D_RECT_F {
        left: WIDTH / 2.0 - 52.0,
        top: 222.0,
        right: WIDTH / 2.0 + 52.0,
        bottom: 256.0,
    };

    fn failed() -> bool {
        SHARED
            .lock()
            .map(|shared| matches!(shared.stage, Stage::Failed(_)))
            .unwrap_or(false)
    }

    unsafe extern "system" fn procedure(
        window: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match message {
            // No frame: the client area is the whole window.
            WM_NCCALCSIZE if wparam.0 != 0 => LRESULT(0),
            // Moved by dragging anywhere but the button.
            WM_NCHITTEST => {
                let x = (lparam.0 & 0xffff) as i16 as i32;
                let y = ((lparam.0 >> 16) & 0xffff) as i16 as i32;
                let mut at = RECT::default();
                let _ = unsafe {
                    windows::Win32::UI::WindowsAndMessaging::GetWindowRect(window, &mut at)
                };
                let scale = unsafe { GetDpiForWindow(window) } as f32 / 96.0;
                let (dx, dy) = ((x - at.left) as f32 / scale, (y - at.top) as f32 / scale);
                let on_button = failed()
                    && (BUTTON.left..=BUTTON.right).contains(&dx)
                    && (BUTTON.top..=BUTTON.bottom).contains(&dy);
                LRESULT(if on_button { HTCLIENT } else { HTCAPTION } as isize)
            }
            WM_SETCURSOR => {
                if let Ok(arrow) = unsafe { LoadCursorW(None, IDC_ARROW) } {
                    unsafe { SetCursor(Some(arrow)) };
                }
                LRESULT(1)
            }
            WM_LBUTTONUP | WM_CHAR if failed() => {
                let _ = unsafe { DestroyWindow(window) };
                LRESULT(0)
            }
            WM_CHANGED => {
                if wparam.0 == 1 {
                    let _ = unsafe { DestroyWindow(window) };
                    return LRESULT(0);
                }
                sync_visibility(window);
                let _ = unsafe { InvalidateRect(Some(window), None, false) };
                LRESULT(0)
            }
            WM_TIMER => {
                let _ = unsafe { InvalidateRect(Some(window), None, false) };
                LRESULT(0)
            }
            WM_ERASEBKGND => LRESULT(1),
            // It stands for the app until the new one is up: Alt+F4 and the
            // window menu's Close end it only once it says that nothing came.
            WM_CLOSE => {
                if failed() {
                    let _ = unsafe { DestroyWindow(window) };
                }
                LRESULT(0)
            }
            WM_PAINT => {
                let mut paint = PAINTSTRUCT::default();
                unsafe { BeginPaint(window, &mut paint) };
                PAINTER.with(|painter| {
                    if let Some(painter) = painter.borrow_mut().as_mut() {
                        painter.paint(window);
                    }
                });
                let _ = unsafe { EndPaint(window, &paint) };
                LRESULT(0)
            }
            WM_SIZE => {
                PAINTER.with(|painter| {
                    if let Some(painter) = painter.borrow_mut().as_mut() {
                        painter.target = None;
                    }
                });
                LRESULT(0)
            }
            WM_DPICHANGED => {
                let suggested = unsafe { &*(lparam.0 as *const RECT) };
                let _ = unsafe {
                    SetWindowPos(
                        window,
                        None,
                        suggested.left,
                        suggested.top,
                        suggested.right - suggested.left,
                        suggested.bottom - suggested.top,
                        SWP_NOZORDER,
                    )
                };
                LRESULT(0)
            }
            // A shutdown while the installer runs would leave half an
            // installation: Windows names what holds it up, and the user
            // may go on anyway.
            WM_QUERYENDSESSION => {
                let installing = SHARED
                    .lock()
                    .map(|shared| shared.installing)
                    .unwrap_or(false);
                if installing {
                    let _ = unsafe {
                        ShutdownBlockReasonCreate(window, w!("Dirac is installing an update."))
                    };
                    return LRESULT(0);
                }
                let _ = unsafe { ShutdownBlockReasonDestroy(window) };
                LRESULT(1)
            }
            WM_DESTROY => {
                let _ = unsafe { KillTimer(Some(window), ANIMATION) };
                WINDOW.store(0, Ordering::SeqCst);
                unsafe { PostQuitMessage(0) };
                LRESULT(0)
            }
            _ => unsafe { DefWindowProcW(window, message, wparam, lparam) },
        }
    }

    fn color(hex: u32, alpha: f32) -> D2D1_COLOR_F {
        D2D1_COLOR_F {
            r: ((hex >> 16) & 0xff) as f32 / 255.0,
            g: ((hex >> 8) & 0xff) as f32 / 255.0,
            b: (hex & 0xff) as f32 / 255.0,
            a: alpha,
        }
    }

    struct Palette {
        background: D2D1_COLOR_F,
        text: D2D1_COLOR_F,
        disc: D2D1_COLOR_F,
        accent: D2D1_COLOR_F,
        track: D2D1_COLOR_F,
        border: D2D1_COLOR_F,
    }

    struct Painter {
        factory: ID2D1Factory,
        format: IDWriteTextFormat,
        palette: Palette,
        /// The logo's two shapes, in device-independent pixels.
        disc: ID2D1Geometry,
        ring: ID2D1Geometry,
        target: Option<ID2D1HwndRenderTarget>,
    }

    fn circle(factory: &ID2D1Factory, x: f32, y: f32, radius: f32) -> Option<ID2D1Geometry> {
        let ellipse = D2D1_ELLIPSE {
            point: windows_numerics::Vector2 { X: x, Y: y },
            radiusX: radius,
            radiusY: radius,
        };
        unsafe { factory.CreateEllipseGeometry(&ellipse) }
            .ok()?
            .cast()
            .ok()
    }

    /// `from` without `cut`.
    fn without(
        factory: &ID2D1Factory,
        from: &ID2D1Geometry,
        cut: &ID2D1Geometry,
    ) -> Option<ID2D1Geometry> {
        let path = unsafe { factory.CreatePathGeometry() }.ok()?;
        let sink = unsafe { path.Open() }.ok()?;
        let simple: ID2D1SimplifiedGeometrySink = sink.cast().ok()?;
        unsafe { from.CombineWithGeometry(cut, D2D1_COMBINE_MODE_EXCLUDE, None, 0.05, &simple) }
            .ok()?;
        unsafe { sink.Close() }.ok()?;
        path.cast().ok()
    }

    impl Painter {
        fn new(dark: bool) -> Option<Self> {
            let factory: ID2D1Factory =
                unsafe { D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, None) }.ok()?;
            let write: IDWriteFactory =
                unsafe { DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED) }.ok()?;
            let format = unsafe {
                write.CreateTextFormat(
                    w!("Segoe UI Variable Text"),
                    None,
                    DWRITE_FONT_WEIGHT_SEMI_BOLD,
                    DWRITE_FONT_STYLE_NORMAL,
                    DWRITE_FONT_STRETCH_NORMAL,
                    14.0,
                    w!("en-us"),
                )
            }
            .ok()?;
            unsafe {
                let _ = format.SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER);
                let _ = format.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER);
            }
            let palette = if dark {
                Palette {
                    background: color(0x1c1c1c, 1.0),
                    text: color(0xf4f4f5, 1.0),
                    disc: color(0xf4f4f5, 1.0),
                    accent: color(0x2676df, 1.0),
                    track: color(0xffffff, 0.12),
                    border: color(0xffffff, 0.08),
                }
            } else {
                Palette {
                    background: color(0xf7f7f7, 1.0),
                    text: color(0x16171a, 1.0),
                    disc: color(0x16171a, 1.0),
                    accent: color(0x2676df, 1.0),
                    track: color(0x000000, 0.1),
                    border: color(0x000000, 0.08),
                }
            };
            // The logo (web/public/res/svg/dirac.svg) on a 24-unit grid: a
            // disc, and a ring that crosses it with a gap, here 4 DIPs to the
            // unit, the logo 96 DIPs wide, its grid's top-left at (102, 54).
            let at = |x: f32, y: f32| (102.0 + x * 4.0, 54.0 + y * 4.0);
            let (dx, dy) = at(11.1, 13.9);
            let (rx, ry) = at(15.1, 7.9);
            let disc = circle(&factory, dx, dy, 7.6 * 4.0)?;
            let outer = circle(&factory, rx, ry, 5.4 * 4.0)?;
            let inner = circle(&factory, rx, ry, 3.4 * 4.0)?;
            let band = without(&factory, &outer, &inner)?;
            let shown_disc = without(&factory, &disc, &band)?;
            let ring = without(&factory, &band, &disc)?;
            Some(Self {
                factory,
                format,
                palette,
                disc: shown_disc,
                ring,
                target: None,
            })
        }

        fn paint(&mut self, window: HWND) {
            if self.target.is_none() {
                let mut client = RECT::default();
                let _ = unsafe { GetClientRect(window, &mut client) };
                let dpi = unsafe { GetDpiForWindow(window) } as f32;
                let properties = D2D1_RENDER_TARGET_PROPERTIES {
                    pixelFormat: D2D1_PIXEL_FORMAT {
                        format: Default::default(),
                        alphaMode: D2D1_ALPHA_MODE_UNKNOWN,
                    },
                    dpiX: dpi,
                    dpiY: dpi,
                    ..Default::default()
                };
                let hwnd = D2D1_HWND_RENDER_TARGET_PROPERTIES {
                    hwnd: window,
                    pixelSize: D2D_SIZE_U {
                        width: (client.right - client.left) as u32,
                        height: (client.bottom - client.top) as u32,
                    },
                    presentOptions: D2D1_PRESENT_OPTIONS_NONE,
                };
                self.target =
                    unsafe { self.factory.CreateHwndRenderTarget(&properties, &hwnd) }.ok();
            }
            let Some(target) = self.target.clone() else {
                return;
            };
            let stage = SHARED
                .lock()
                .map(|shared| shared.stage.clone())
                .unwrap_or(Stage::Starting);
            let version = VERSION.with(|version| version.borrow().clone());
            let brush =
                |color: &D2D1_COLOR_F| unsafe { target.CreateSolidColorBrush(color, None) }.ok();
            let (Some(text), Some(disc), Some(accent), Some(track), Some(border)) = (
                brush(&self.palette.text),
                brush(&self.palette.disc),
                brush(&self.palette.accent),
                brush(&self.palette.track),
                brush(&self.palette.border),
            ) else {
                return;
            };
            let seconds = BEGAN.with(|began| began.elapsed().as_secs_f32());
            unsafe {
                target.BeginDraw();
                target.Clear(Some(&self.palette.background));
                target.DrawRectangle(
                    &D2D_RECT_F {
                        left: 0.5,
                        top: 0.5,
                        right: WIDTH - 0.5,
                        bottom: HEIGHT - 0.5,
                    },
                    &border,
                    1.0,
                    None,
                );
                target.FillGeometry(&self.disc, &disc, None);
                target.FillGeometry(&self.ring, &accent, None);
            }
            let line = match &stage {
                Stage::Downloading(Some(share)) => {
                    format!(
                        "Downloading Dirac {version} · {}%",
                        (share * 100.0).floor() as u32
                    )
                }
                Stage::Downloading(None) => format!("Downloading Dirac {version}…"),
                Stage::Installing => format!("Installing Dirac {version}…"),
                Stage::Starting => "Starting Dirac…".to_owned(),
                Stage::Failed(why) => why.clone(),
            };
            let line: Vec<u16> = line.encode_utf16().collect();
            unsafe {
                target.DrawText(
                    &line,
                    &self.format,
                    &D2D_RECT_F {
                        left: 16.0,
                        top: 176.0,
                        right: WIDTH - 16.0,
                        bottom: 208.0,
                    },
                    &text,
                    D2D1_DRAW_TEXT_OPTIONS_NONE,
                    DWRITE_MEASURING_MODE_NATURAL,
                );
            }
            let bar = D2D_RECT_F {
                left: WIDTH / 2.0 - 90.0,
                top: 232.0,
                right: WIDTH / 2.0 + 90.0,
                bottom: 238.0,
            };
            let pill = |rect: D2D_RECT_F| D2D1_ROUNDED_RECT {
                rect,
                radiusX: 3.0,
                radiusY: 3.0,
            };
            match stage {
                Stage::Failed(_) => unsafe {
                    target.FillRoundedRectangle(
                        &D2D1_ROUNDED_RECT {
                            rect: BUTTON,
                            radiusX: 8.0,
                            radiusY: 8.0,
                        },
                        &accent,
                    );
                    let close: Vec<u16> = "Close".encode_utf16().collect();
                    if let Ok(white) = target.CreateSolidColorBrush(&color(0xffffff, 1.0), None) {
                        target.DrawText(
                            &close,
                            &self.format,
                            &BUTTON,
                            &white,
                            D2D1_DRAW_TEXT_OPTIONS_NONE,
                            DWRITE_MEASURING_MODE_NATURAL,
                        );
                    }
                },
                Stage::Downloading(Some(share)) => {
                    // Toward the share done, never past it.
                    let shown = SHOWN.with(|shown| {
                        let next = shown.get() + (share - shown.get()) * 0.18;
                        let next = next.min(share);
                        shown.set(next);
                        next
                    });
                    unsafe {
                        target.FillRoundedRectangle(&pill(bar), &track);
                        if shown > 0.0 {
                            let width = (bar.right - bar.left) * shown;
                            target.FillRoundedRectangle(
                                &pill(D2D_RECT_F {
                                    right: bar.left + width.max(6.0),
                                    ..bar
                                }),
                                &accent,
                            );
                        }
                    }
                }
                _ => {
                    // How long it takes is not known: a part of the bar
                    // goes across it, and says only that work goes on.
                    let width = bar.right - bar.left;
                    let part = width * 0.32;
                    let phase = (seconds / 1.5).fract();
                    let eased = phase * phase * (3.0 - 2.0 * phase);
                    let start = bar.left - part + (width + part) * eased;
                    let left = start.max(bar.left);
                    let right = (start + part).min(bar.right);
                    unsafe {
                        target.FillRoundedRectangle(&pill(bar), &track);
                        if right - left > 1.0 {
                            target.FillRoundedRectangle(
                                &pill(D2D_RECT_F { left, right, ..bar }),
                                &accent,
                            );
                        }
                    }
                }
            }
            if unsafe { target.EndDraw(None, None) }.is_err() {
                self.target = None;
            }
        }
    }
}
