//! The update window (src/bin/dirac-update.rs) from the app's side, on
//! Windows: from the user's Install on, it stands for the app. The app
//! starts it, waits until it reports ready while holding the installation
//! lock, tells it how the download goes, and hands it the installer, which
//! it runs silently; the app ends only once the window confirms `started`.
//! Where the program is missing, does not report ready in time, or asks for
//! passive installation, the update installs through the updater's own
//! passive installer run.

use std::{
    io::{BufRead, BufReader, Write},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use tauri::AppHandle;
use windows::{
    core::{w, HSTRING, PCWSTR},
    Win32::{
        Foundation::{CloseHandle, HANDLE, HWND, RECT},
        Storage::FileSystem::{
            CreateFileW, GetDiskFreeSpaceExW, DELETE, FILE_FLAG_DELETE_ON_CLOSE,
            FILE_GENERIC_WRITE, FILE_SHARE_MODE, OPEN_ALWAYS,
        },
        System::{
            Registry::{
                RegCloseKey, RegDeleteValueW, RegFlushKey, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER,
                KEY_QUERY_VALUE, KEY_SET_VALUE,
            },
            Threading::{OpenEventW, SetEvent, EVENT_MODIFY_STATE},
        },
        UI::WindowsAndMessaging::{AllowSetForegroundWindow, GetWindowRect},
    },
};

use crate::{appearance, desktop};

const PROGRAM: &str = "dirac-update.exe";
/// Where the running helper moves itself aside before launching the installer.
const OLD_PROGRAM: &str = "dirac-update.old.exe";
/// Legacy name used by an earlier helper before `.old.exe`.
const LEGACY_OLD_PROGRAM: &str = "dirac-update.exe.old";
/// Exclusive lock held by an active helper or repair run.
const LOCK_FILE: &str = "dirac-update.lock";
/// Written by NSIS_HOOK_POSTINSTALL once every file and registry entry is in place.
const DONE_FILE: &str = "dirac-update.done";
/// Named event signaled once the main window has loaded Dirac's own page.
const STARTED_EVENT: PCWSTR = w!("Local\\Dirac-started");
const RUN_ONCE: PCWSTR = w!("Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce");
const REPAIR_VALUES: [PCWSTR; 3] = [
    w!("!Dirac update"),
    w!("!Dirac update retry"),
    w!("Dirac update"),
];
/// Told by the update window to the app it starts after a failed install.
pub(crate) const UPDATE_FAILED: &str = "--update-failed";
/// Windows' code for "the user said no", here to the administrator's prompt.
const CANCELLED: u32 = 1223;
/// How long the helper has to open its window and take the installation lock.
const READY_WAIT: Duration = Duration::from_secs(5);
/// How long the helper has to prepare recovery and start the installer.
const INSTALL_HANDOFF_WAIT: Duration = Duration::from_secs(60);

struct InstallLock(HANDLE);

impl Drop for InstallLock {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

fn acquire_lock(folder: &Path) -> Option<InstallLock> {
    let path = HSTRING::from(folder.join(LOCK_FILE).as_path());
    let handle = unsafe {
        CreateFileW(
            &path,
            FILE_GENERIC_WRITE.0 | DELETE.0,
            FILE_SHARE_MODE(0),
            None,
            OPEN_ALWAYS,
            FILE_FLAG_DELETE_ON_CLOSE,
            None,
        )
    }
    .ok()?;
    Some(InstallLock(handle))
}

/// Tells a waiting update window that this instance's page is up.
pub(crate) fn signal_started() {
    static SIGNALED: AtomicBool = AtomicBool::new(false);
    if SIGNALED.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Ok(event) = unsafe { OpenEventW(EVENT_MODIFY_STATE, false, STARTED_EVENT) } {
        let _ = unsafe { SetEvent(event) };
        let _ = unsafe { CloseHandle(event) };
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
        for name in REPAIR_VALUES {
            let _ = unsafe { RegDeleteValueW(key, name) };
        }
        let _ = unsafe { RegFlushKey(key) };
        let _ = unsafe { RegCloseKey(key) };
    }
}

pub(crate) struct Window {
    app: AppHandle,
    child: Child,
    input: ChildStdin,
    answers: Receiver<String>,
    /// What was told last of the download, and when.
    told: Option<(u64, Instant)>,
    ended: bool,
    /// Whether the main window was in the tray: it then stays there.
    was_away: bool,
}

fn program() -> Option<PathBuf> {
    let program = std::env::current_exe().ok()?.parent()?.join(PROGRAM);
    program.is_file().then_some(program)
}

/// Removes what an earlier completed update left beside the app. Does nothing
/// while an update helper or repair run holds `dirac-update.lock`.
pub(crate) fn tidy(app_version: &str) {
    let Some(folder) = std::env::current_exe()
        .ok()
        .and_then(|exe| Some(exe.parent()?.to_owned()))
    else {
        return;
    };
    let Some(_lock) = acquire_lock(&folder) else {
        return;
    };
    let helper = folder.join(PROGRAM);
    let old = folder.join(OLD_PROGRAM);
    let legacy = folder.join(LEGACY_OLD_PROGRAM);
    if helper.is_file() {
        let _ = std::fs::remove_file(&old);
        let _ = std::fs::remove_file(&legacy);
    } else if old.is_file() {
        let _ = std::fs::rename(&old, &helper);
        let _ = std::fs::remove_file(&legacy);
    } else if legacy.is_file() {
        let _ = std::fs::rename(&legacy, &helper);
    }
    // Only clean up backup/repair state when the installer's completion mark
    // confirms this version finished installing (for example, if the helper
    // was killed after launching the installer). An unfinished install without
    // a mark stays untouched for `--repair`.
    let done = folder.join(DONE_FILE);
    if std::fs::read_to_string(&done)
        .ok()
        .is_some_and(|text| !text.trim().is_empty() && text.trim() == app_version)
    {
        if let Some((_, aside)) = aside_program() {
            let _ = std::fs::remove_file(aside);
        }
        let _ = std::fs::remove_file(&done);
        forget_repair();
    }
    // An installer whose window was ended before it could clean up after
    // itself leaves its folder behind.
    if let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) {
        for entry in entries.flatten() {
            if is_left_installer(&entry) {
                let _ = remove_left_installer(&entry.path());
            }
        }
    }
}

/// The app's program and where the update window backs it up while the
/// installer runs (see dirac-update.rs).
fn aside_program() -> Option<(PathBuf, PathBuf)> {
    let program = std::env::current_exe().ok()?;
    let mut name = program.file_name()?.to_owned();
    name.push(".prev");
    let aside = program.with_file_name(name);
    Some((program, aside))
}

/// Free bytes on the disk of `path`.
fn free_space(path: &Path) -> Option<u64> {
    let mut free = 0;
    unsafe { GetDiskFreeSpaceExW(&HSTRING::from(path), Some(&mut free), None, None) }.ok()?;
    Some(free)
}

/// The room an update needs: the installer, beside it a new program as
/// large as the one there now (the old one stays until the installer
/// ended well), and some to spare.
fn room_for_update(installer: u64) -> Option<u64> {
    let folder = std::env::current_exe().ok()?.parent()?.to_owned();
    let installed: u64 = std::fs::read_dir(&folder)
        .ok()?
        .flatten()
        .filter_map(|file| file.metadata().ok())
        .filter(|metadata| metadata.is_file())
        .map(|metadata| metadata.len())
        .sum();
    let needed = installer + installed + 64 * 1024 * 1024;
    let free = free_space(&folder)?.min(free_space(&std::env::temp_dir())?);
    Some(needed.saturating_sub(free))
}

/// Whether this is a folder `install` made: its name as `install` gives it,
/// a folder itself and not a link to one, and in it nothing but installers.
fn is_left_installer(entry: &std::fs::DirEntry) -> bool {
    let name = entry.file_name();
    let Some(name) = name.to_str() else {
        return false;
    };
    let Some((head, tail)) = name.rsplit_once("-update-") else {
        return false;
    };
    let ours = head.starts_with("Dirac-")
        && tail.split_once('-').is_some_and(|(pid, stamp)| {
            [pid, stamp]
                .iter()
                .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
        });
    ours && entry.file_type().is_ok_and(|kind| kind.is_dir())
        && std::fs::read_dir(entry.path()).is_ok_and(|inside| {
            inside.flatten().all(|file| {
                file.file_type().is_ok_and(|kind| kind.is_file())
                    && file.file_name().to_str().is_some_and(|file| {
                        file.starts_with("Dirac-") && file.ends_with("-setup.exe")
                    })
            })
        })
}

/// Removes its installers one by one, then the folder if that left it
/// empty: never more than what `is_left_installer` saw. One still running is
/// kept.
fn remove_left_installer(folder: &std::path::Path) -> std::io::Result<()> {
    for file in std::fs::read_dir(folder)?.flatten() {
        let name = file.file_name();
        if name
            .to_str()
            .is_some_and(|name| name.starts_with("Dirac-") && name.ends_with("-setup.exe"))
            && file.file_type()?.is_file()
        {
            std::fs::remove_file(file.path())?;
        }
    }
    std::fs::remove_dir(folder)
}

impl Window {
    /// Opens the helper over the main window (or in the middle of the screen
    /// while the window is away), waits up to 5 seconds for `ready`, and only
    /// then takes the main window off the screen, to which it comes back
    /// unless it was in the tray. Returns `None` if the helper
    /// is missing, fails to start, or does not report `ready` in time.
    pub(crate) fn open(app: &AppHandle, version: &str) -> Option<Self> {
        let program = program()?;
        let app_path = std::env::current_exe().ok()?;
        let dark = appearance::for_new_window(app).1 .0 < 0x80;
        let mut command = Command::new(program);
        command
            .arg("--version")
            .arg(version)
            .arg("--app")
            .arg(&app_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if dark {
            command.arg("--dark");
        }
        if desktop::main_window_on_screen(app) {
            let mut rect = RECT::default();
            if let Some(window) = desktop::main_window_handle(app) {
                if unsafe { GetWindowRect(HWND(window as _), &mut rect) }.is_ok() {
                    command.arg("--near").arg(format!(
                        "{},{},{},{}",
                        rect.left, rect.top, rect.right, rect.bottom
                    ));
                }
            }
        }
        // Without a console of its own.
        command.creation_flags(0x0800_0000);
        let mut child = command
            .spawn()
            .inspect_err(|err| eprintln!("failed to open the update window: {err}"))
            .ok()?;
        let _ = unsafe { AllowSetForegroundWindow(child.id()) };
        let input = child.stdin.take()?;
        let stdout = child.stdout.take()?;
        let (tx, answers) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if tx.send(line.trim().to_owned()).is_err() {
                    break;
                }
            }
        });
        if !matches!(answers.recv_timeout(READY_WAIT), Ok(ref line) if line == "ready") {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        let was_away = !desktop::main_window_shown(app);
        let _ = desktop::step_aside_for_update(app);
        Some(Self {
            app: app.clone(),
            child,
            input,
            answers,
            told: None,
            ended: false,
            was_away,
        })
    }

    /// Whether the main window was in the tray when this one opened.
    pub(crate) fn found_it_away(&self) -> bool {
        self.was_away
    }

    /// Brings the main window back, if it was open.
    fn bring_back(&self) {
        if !self.was_away {
            let _ = desktop::surface_main_window(&self.app);
        }
    }

    fn say(&mut self, line: &str) {
        let _ = writeln!(self.input, "{line}").and_then(|()| self.input.flush());
    }

    /// How much of the download is done, and of how much when known. Told
    /// at most ten times a second, and always at the end.
    pub(crate) fn got(&mut self, done: u64, total: Option<u64>) {
        // Gone (it should not end by itself): the main window comes back at
        // once, and the update is not installed.
        if !self.ended && self.gone() {
            self.ended = true;
            self.bring_back();
        }
        if self.ended {
            return;
        }
        let now = Instant::now();
        let at_end = total == Some(done);
        if !at_end
            && self
                .told
                .is_some_and(|(_, when)| now.duration_since(when) < Duration::from_millis(100))
        {
            return;
        }
        self.told = Some((done, now));
        let total = total.map_or("-".to_owned(), |total| total.to_string());
        self.say(&format!("got {done} {total}"));
    }

    /// Steps aside for a question of the app's.
    pub(crate) fn hide(&mut self) {
        self.say("hide");
        self.bring_back();
    }

    pub(crate) fn show(&mut self) {
        let _ = unsafe { AllowSetForegroundWindow(self.child.id()) };
        self.say("show");
        let _ = desktop::step_aside_for_update(&self.app);
    }

    /// Closes it, and brings the main window back.
    pub(crate) fn end(&mut self) {
        if self.ended {
            return;
        }
        self.ended = true;
        self.say("end");
        self.bring_back();
    }

    /// Writes the installer beside nothing of the app's, and has the window
    /// run it. Only `Ok(())` (on an explicit `started` reply) lets the app
    /// exit. Any EOF, timeout or failure leaves the app running to report it,
    /// and `Passive` hands off to the updater's own passive installer.
    pub(crate) fn install(&mut self, version: &str, bytes: &[u8]) -> Result<(), InstallError> {
        if self.gone() {
            self.bring_back();
            return Err(InstallError::WindowGone);
        }
        // A full disk would stop the installer halfway: better not begin.
        if room_for_update(bytes.len() as u64).is_some_and(|missing| missing > 0) {
            return Err(InstallError::Write(std::io::Error::from_raw_os_error(112)));
        }
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |since| since.as_nanos());
        let folder = std::env::temp_dir().join(format!(
            "Dirac-{version}-update-{}-{stamp}",
            std::process::id()
        ));
        let installer = folder.join(format!("Dirac-{version}-setup.exe"));
        std::fs::create_dir_all(&folder)
            .and_then(|()| std::fs::write(&installer, bytes))
            .map_err(InstallError::Write)?;
        let _ = unsafe { AllowSetForegroundWindow(self.child.id()) };
        self.say(&format!("install {}", installer.display()));
        match self.answers.recv_timeout(INSTALL_HANDOFF_WAIT) {
            Ok(answer) if answer == "started" => {
                self.ended = true;
                Ok(())
            }
            Ok(answer) if answer == "passive" => {
                remove(&installer);
                self.ended = true;
                wait_child_exit(&mut self.child, Duration::from_secs(2));
                self.bring_back();
                Err(InstallError::Passive)
            }
            Ok(answer) => {
                remove(&installer);
                let code = answer
                    .strip_prefix("failed ")
                    .and_then(|code| code.trim().parse().ok())
                    .unwrap_or(0);
                Err(if code == CANCELLED {
                    InstallError::Refused
                } else {
                    InstallError::NotStarted(code)
                })
            }
            Err(_) => {
                remove(&installer);
                self.ended = true;
                self.bring_back();
                Err(InstallError::WindowGone)
            }
        }
    }

    fn gone(&mut self) -> bool {
        !matches!(self.child.try_wait(), Ok(None))
    }
}

impl Drop for Window {
    fn drop(&mut self) {
        self.end();
    }
}

fn wait_child_exit(child: &mut Child, limit: Duration) {
    let began = Instant::now();
    while began.elapsed() < limit {
        if !matches!(child.try_wait(), Ok(None)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn remove(installer: &Path) {
    let _ = std::fs::remove_file(installer);
    if let Some(folder) = installer.parent() {
        let _ = std::fs::remove_dir(folder);
    }
}

#[derive(Debug)]
pub(crate) enum InstallError {
    /// The installer could not be written: often a full disk.
    Write(std::io::Error),
    /// The user did not allow it, at Windows' prompt for an administrator.
    Refused,
    NotStarted(u32),
    /// The update window ended or stopped answering before confirming `started`.
    WindowGone,
    /// The helper could not prepare safe recovery and asked for passive install.
    Passive,
}
