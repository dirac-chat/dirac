//! The update window (src/bin/dirac-update.rs) from the app's side, on
//! Windows: from the user's Install on, it stands for the app. The app
//! starts it, tells it how the download goes, and hands it the installer,
//! which it runs silently; the app then ends. Where the program is missing
//! (a build without it), the update installs as before, through the
//! updater's own installer run.

use std::{
    io::{BufRead, BufReader, Write},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use tauri::AppHandle;
use windows::{
    core::HSTRING,
    Win32::{
        Foundation::{HWND, RECT},
        Storage::FileSystem::GetDiskFreeSpaceExW,
        UI::WindowsAndMessaging::{AllowSetForegroundWindow, GetWindowRect},
    },
};

use crate::{appearance, desktop};

const PROGRAM: &str = "dirac-update.exe";
/// Where the installer's hook moves the running program aside.
const OLD_PROGRAM: &str = "dirac-update.exe.old";
/// Told by the update window to the app it starts after a failed install.
pub(crate) const UPDATE_FAILED: &str = "--update-failed";
/// Windows' code for "the user said no", here to the administrator's prompt.
const CANCELLED: u32 = 1223;

pub(crate) struct Window {
    app: AppHandle,
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    /// What was told last of the download, and when.
    told: Option<(u64, Instant)>,
    ended: bool,
}

fn program() -> Option<PathBuf> {
    let program = std::env::current_exe().ok()?.parent()?.join(PROGRAM);
    program.is_file().then_some(program)
}

/// Removes what an earlier update left beside the app. A folder only an
/// administrator may change keeps it until the next installer removes it.
pub(crate) fn tidy() {
    if let Some(folder) = std::env::current_exe()
        .ok()
        .and_then(|exe| Some(exe.parent()?.to_owned()))
    {
        if let Some(aside) = aside_program() {
            if aside.0.is_file() {
                let _ = std::fs::remove_file(&aside.1);
            }
        }
        let old = folder.join(OLD_PROGRAM);
        // An installer that stopped before it copied anything (it could not
        // close the app, say) has renamed the program and put none in its
        // place: the old one is the one to keep.
        if folder.join(PROGRAM).is_file() {
            let _ = std::fs::remove_file(old);
        } else if old.is_file() {
            let _ = std::fs::rename(old, folder.join(PROGRAM));
        }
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

/// The app's program and where the update window sets it aside while the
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
    /// Opens it over the main window, or in the middle of the screen while
    /// the window is away, and takes the main window off the screen.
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
        let output = BufReader::new(child.stdout.take()?);
        let window = Self {
            app: app.clone(),
            child,
            input,
            output,
            told: None,
            ended: false,
        };
        // Its own window is up a moment later; the main one goes then.
        let aside = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(250)).await;
            let _ = desktop::step_aside_for_update(&aside);
        });
        Some(window)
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
            let _ = desktop::surface_main_window(&self.app);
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

    /// Steps aside for a question of the app's, over the main window.
    pub(crate) fn hide(&mut self) {
        self.say("hide");
        let _ = desktop::surface_main_window(&self.app);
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
        let _ = desktop::surface_main_window(&self.app);
    }

    /// Writes the installer beside nothing of the app's, and has the window
    /// run it. Once it runs, the app must end. The Windows error code when it
    /// does not run; the file is then removed.
    pub(crate) fn install(&mut self, version: &str, bytes: &[u8]) -> Result<(), InstallError> {
        if self.gone() {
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
        let answer = self.answer();
        if answer.as_deref() == Some("started") {
            self.ended = true;
            return Ok(());
        }
        if answer.is_none() {
            // The window ended before it answered: it may have started the
            // installer first. A running installer cannot be deleted, and
            // then the app must end for it, as for "started": the installer
            // starts the new version itself.
            std::thread::sleep(std::time::Duration::from_secs(1));
            if installer.is_file() && std::fs::remove_file(&installer).is_err() {
                self.ended = true;
                return Ok(());
            }
            remove(&installer);
            // It may have set the program aside before it ended.
            if let Some((program, aside)) = aside_program() {
                if !program.is_file() && aside.is_file() {
                    let _ = std::fs::rename(aside, program);
                }
            }
            return Err(InstallError::WindowGone);
        }
        remove(&installer);
        let code = answer
            .as_deref()
            .and_then(|answer| answer.strip_prefix("failed "))
            .and_then(|code| code.trim().parse().ok())
            .unwrap_or(0);
        Err(if code == CANCELLED {
            InstallError::Refused
        } else {
            InstallError::NotStarted(code)
        })
    }

    fn gone(&mut self) -> bool {
        !matches!(self.child.try_wait(), Ok(None))
    }

    fn answer(&mut self) -> Option<String> {
        let mut line = String::new();
        match self.output.read_line(&mut line) {
            Ok(0) | Err(_) => None,
            Ok(_) => Some(line.trim().to_owned()),
        }
    }
}

impl Drop for Window {
    fn drop(&mut self) {
        self.end();
    }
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
    /// The update window ended before the installer ran.
    WindowGone,
}
