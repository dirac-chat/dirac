//! What the user sees of an update on Windows, from the download to the new
//! version's start: one small window of Dirac's own (the logo, a line of
//! text, a progress bar), never a window of the installer.
//!
//! The app starts this program when the user chooses Install, and tells it
//! on its standard input how the download goes (`got <bytes> <total>`), to
//! step aside while the app asks a question (`hide`, `show`), to end
//! (`end`), or to install (`install <installer>`). It answers `started`
//! once the installer runs, and the app then ends, or `failed <code>` when
//! the installer could not be started, and the app goes on.
//!
//! It runs from the installed folder. The installer cannot replace a running
//! program, so the installer's hook (windows/hooks.nsh) first moves this one
//! aside, to `dirac-update.exe.old`, which the next start of the app or the
//! next installer removes.
//!
//! Once the installer runs, this program alone answers for what follows:
//! - the installer ends well: the installer starts the new version (`/R`);
//!   this program waits for its window, starts it itself when it does not
//!   come, and then ends;
//! - the installer fails or does not end in time: the version that is there
//!   is started with `--update-failed`, and says so;
//! - nothing comes: the window says so, with a button that closes it.
//!
//! The window never ends its waiting without an end: every wait has a limit.

#![cfg_attr(windows, windows_subsystem = "windows")]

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
                    MonitorFromPoint, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
                    MONITOR_DEFAULTTOPRIMARY, PAINTSTRUCT,
                },
            },
            System::{
                LibraryLoader::GetModuleHandleW,
                Registry::{
                    RegCloseKey, RegCreateKeyExW, RegDeleteKeyValueW, RegFlushKey, RegSetValueExW,
                    HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ,
                },
                Shutdown::{ShutdownBlockReasonCreate, ShutdownBlockReasonDestroy},
                Threading::{
                    CreateProcessW, GetExitCodeProcess, OpenProcess, QueryFullProcessImageNameW,
                    TerminateProcess, WaitForSingleObject, PROCESS_INFORMATION, PROCESS_NAME_WIN32,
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

    /// The window's size in device-independent pixels.
    const WIDTH: f32 = 300.0;
    const HEIGHT: f32 = 300.0;
    /// How long the installer may take before it is taken as failed.
    const INSTALL_PATIENCE: Duration = Duration::from_secs(10 * 60);
    /// How long the new version's window may take to come, once from the
    /// installer and once more after this program started it itself.
    const START_PATIENCE: Duration = Duration::from_secs(20);
    /// Told to the app that is started after a failed installation.
    const UPDATE_FAILED: &str = "--update-failed";

    /// Repaint, from another thread.
    const WM_CHANGED: u32 = WM_APP + 1;
    const ANIMATION: usize = 1;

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
        version: String,
        app: PathBuf,
        /// The app's window (left, top, right, bottom), to stand in the
        /// middle of; the screen's middle without one.
        near: Option<RECT>,
    }

    fn options() -> Options {
        let mut options = Options {
            dark: false,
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

    pub fn main() {
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let options = options();
        let app = options.app.clone();
        let version = options.version.clone();
        std::thread::spawn(move || follow(&app, &version));
        let Some(painter) = Painter::new(options.dark) else {
            return;
        };
        PAINTER.with(|slot| *slot.borrow_mut() = Some(painter));
        VERSION.with(|slot| *slot.borrow_mut() = options.version.clone());
        if show(&options).is_none() {
            return;
        }
        let mut message = MSG::default();
        while unsafe { GetMessageW(&mut message, None, 0, 0) }.as_bool() {
            let _ = unsafe { TranslateMessage(&message) };
            unsafe { DispatchMessageW(&message) };
        }
    }

    /// The app's words, then the installer; on another thread than the
    /// window.
    fn follow(app: &Path, version: &str) {
        let stdin = std::io::stdin();
        let mut lines = stdin.lock().lines();
        let installer = loop {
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
                    });
                    let aside = set_aside(app);
                    match run_installer(Path::new(path)) {
                        Ok(process) => {
                            answer("started");
                            break (process, PathBuf::from(path));
                        }
                        Err(code) => {
                            if aside {
                                put_back(app);
                            }
                            answer(&format!("failed {code}"));
                            set(|shared| shared.stage = Stage::Downloading(Some(1.0)));
                        }
                    }
                }
                ("end", _) => {
                    quit();
                    return;
                }
                _ => {}
            }
        };
        drop(lines);
        let (process, path) = installer;
        set(|shared| shared.installing = true);
        let ended = wait_for(process, INSTALL_PATIENCE);
        set(|shared| shared.installing = false);
        // The installer and its folder are left to nobody else.
        let _ = std::fs::remove_file(&path);
        if let Some(folder) = path.parent() {
            let _ = std::fs::remove_dir(folder);
        }
        // Whatever starts the app next may come to the front.
        let _ = unsafe { AllowSetForegroundWindow(ASFW_ANY) };
        set(|shared| shared.stage = Stage::Starting);
        // The installer may end well without having replaced the app (a
        // file it could not write): what counts is the version there now.
        // A program cut off in the middle (a full disk) has no version.
        let failed = ended != Some(0) || installed_version(app).as_deref() != Some(version);
        if failed {
            put_back(app);
        } else {
            let _ = std::fs::remove_file(aside_path(app));
        }
        forget_repair();
        if failed {
            start(app, Some(UPDATE_FAILED));
        }
        if !failed && window_of(app, START_PATIENCE) {
            return quit();
        }
        if !failed {
            start(app, None);
        }
        if window_of(app, START_PATIENCE) {
            return quit();
        }
        set(|shared| {
            shared.visible = true;
            shared.stage = Stage::Failed(if failed {
                "Dirac could not be updated, and does not start. Download it again from dirac.chat."
                    .to_owned()
            } else {
                format!("Dirac {version} is installed, but did not start. Start it from the Start menu.")
            })
        });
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
    /// once done. Windows asks for an administrator first where the app is
    /// installed for all users. The error code when it does not run.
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

    /// Where the app's program waits while the installer writes the new one.
    fn aside_path(app: &Path) -> PathBuf {
        let mut name = app.file_name().unwrap_or_default().to_owned();
        name.push(".prev");
        app.with_file_name(name)
    }

    const REPAIR: PCWSTR = w!("Dirac update");
    const RUN_ONCE: PCWSTR = w!("Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce");

    /// Moves the app's program aside (a running program may be renamed),
    /// so that an installer that stops halfway, on a full disk say, can be
    /// undone; and has Windows put it back at the next sign-in, should the
    /// PC go off before this window could. Whether it was moved.
    fn set_aside(app: &Path) -> bool {
        let aside = aside_path(app);
        let _ = std::fs::remove_file(&aside);
        // The way back is on the disk before the program moves: Windows
        // writes the registry out lazily, a few seconds later.
        let command = wide(&format!(
            "cmd.exe /d /c if exist \"{aside}\" move /y \"{aside}\" \"{app}\"",
            aside = aside.display(),
            app = app.display()
        ));
        let mut key = HKEY::default();
        if unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                RUN_ONCE,
                None,
                None,
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE,
                None,
                &mut key,
                None,
            )
        }
        .is_ok()
        {
            let bytes = unsafe {
                std::slice::from_raw_parts(command.as_ptr().cast::<u8>(), command.len() * 2)
            };
            let _ = unsafe { RegSetValueExW(key, REPAIR, None, REG_SZ, Some(bytes)) };
            let _ = unsafe { RegFlushKey(key) };
            let _ = unsafe { RegCloseKey(key) };
        }
        if std::fs::rename(app, &aside).is_err() {
            forget_repair();
            return false;
        }
        true
    }

    /// Puts the app's program back from beside it, over whatever the
    /// installer left in its place.
    fn put_back(app: &Path) {
        let aside = aside_path(app);
        if aside.is_file() {
            let _ = std::fs::remove_file(app);
            let _ = std::fs::rename(&aside, app);
        }
    }

    fn forget_repair() {
        let _ = unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, RUN_ONCE, REPAIR) };
    }

    /// The process's exit code, or none when it did not end in time (it is
    /// then ended).
    fn wait_for(process: HANDLE, patience: Duration) -> Option<u32> {
        let waited = unsafe { WaitForSingleObject(process, patience.as_millis() as u32) };
        let code = if waited == WAIT_OBJECT_0 {
            let mut code = 0;
            unsafe { GetExitCodeProcess(process, &mut code) }
                .ok()
                .map(|()| code)
        } else {
            let _ = unsafe { TerminateProcess(process, 1) };
            None
        };
        let _ = unsafe { CloseHandle(process) };
        code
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

    /// Waits until a window of `app` is on screen.
    fn window_of(app: &Path, patience: Duration) -> bool {
        let began = Instant::now();
        while began.elapsed() < patience {
            if app_window(app) {
                // Its first frame comes a moment after the window.
                std::thread::sleep(Duration::from_millis(400));
                return true;
            }
            std::thread::sleep(Duration::from_millis(150));
        }
        false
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
