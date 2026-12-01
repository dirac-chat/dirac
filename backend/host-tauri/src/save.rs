//! Saving files where the user chose to: an attachment, downloaded by the
//! backend, or bytes the page made itself (a key export, a recovery key).
//!
//! The page never names a place on disk. It asks for a file in two steps:
//!
//! - `download` fetches an attachment, named by its `dirac-media` address,
//!   into a file of the app's cache, a part at a time, decrypted when the
//!   address is an encrypted one. Progress arrives on a channel, and
//!   `cancel_save` stops it. The answer says how large the file is and what
//!   it looks like, from which the page makes up its name.
//! - `save` puts that file, or a file staged with `stage`, under the name the
//!   page gives, either where the user picks in the system's Save dialog
//!   (opened here, never by the page) or in the download folder. The name is
//!   only a suggestion to the dialog, and only a file name in the download
//!   folder: it can name no other directory.
//!
//! So every write goes to a destination the system's picker returned to this
//! code in the same call, or into the download folder under a name that does
//! not exist yet. On macOS and Android the dialog always opens: Android has
//! no other way to reach shared storage, and on macOS the user is asked as
//! the platform expects.
//!
//! A file waits in the cache only between the two steps. A reload of the
//! page that asked drops its files, and what an earlier run left there is
//! removed when the app starts.

use std::{
    collections::HashMap,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};

use dirac_core::Backend;
use matrix_sdk::{media::MediaFormat, ruma::events::room::MediaSource};
use serde::{Deserialize, Serialize};
use tauri::{Manager, Runtime};
use tokio::sync::watch;

use crate::media;

/// How often progress is reported at most.
const PROGRESS_EVERY: Duration = Duration::from_millis(100);

/// Files on their way to the user, by the ID the page gave them.
pub(crate) struct Saves {
    /// Where downloads wait (in the app's cache).
    dir: PathBuf,
    files: Mutex<HashMap<String, Pending>>,
}

struct Pending {
    /// The webview that asked.
    label: String,
    state: PendingState,
}

enum PendingState {
    /// Still downloading; sending `true` stops it.
    Running(watch::Sender<bool>),
    /// Downloaded into this file.
    Ready(PathBuf),
}

/// What `download` reports while it runs.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Progress {
    pub received: u64,
    /// The size of the file, when the homeserver says.
    pub total: Option<u64>,
}

/// A finished download.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Downloaded {
    pub size: u64,
    /// What the file is, when it is a picture, a sound or a video.
    pub content_type: Option<String>,
}

/// Where `save` should put the file.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Destination {
    /// Where the user picks in the Save dialog.
    Ask,
    /// In the download folder, where the platform allows it; otherwise
    /// where the user picks.
    Downloads,
}

/// What came of `save`.
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Saved {
    Saved,
    /// The user closed the Save dialog without picking a place.
    Dismissed,
}

impl Saves {
    pub(crate) fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            files: Mutex::new(HashMap::new()),
        }
    }

    /// Removes whatever an earlier run left in the cache.
    pub(crate) fn clean(&self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }

    /// Forgets the files a window had asked for: stops their downloads and
    /// removes what they downloaded.
    pub(crate) fn drop_window(&self, label: &str) {
        let gone: Vec<Pending> = {
            let mut files = self.files.lock().unwrap();
            let ids: Vec<String> = files
                .iter()
                .filter(|(_, p)| p.label == label)
                .map(|(id, _)| id.clone())
                .collect();
            ids.iter().filter_map(|id| files.remove(id)).collect()
        };
        gone.into_iter().for_each(discard);
    }

    /// Stops a download, or removes a file that waits to be saved.
    pub(crate) fn cancel(&self, label: &str, id: &str) {
        let pending = {
            let mut files = self.files.lock().unwrap();
            match files.get(id) {
                Some(p) if p.label == label => files.remove(id),
                _ => None,
            }
        };
        if let Some(pending) = pending {
            discard(pending);
        }
    }

    /// Takes the downloaded file `id` of the window `label`.
    fn take_ready(&self, label: &str, id: &str) -> Result<PathBuf, String> {
        let mut files = self.files.lock().unwrap();
        match files.get(id) {
            Some(Pending {
                label: owner,
                state: PendingState::Ready(_),
            }) if owner == label => match files.remove(id) {
                Some(Pending {
                    state: PendingState::Ready(path),
                    ..
                }) => Ok(path),
                _ => unreachable!(),
            },
            Some(Pending {
                label: owner,
                state: PendingState::Running(_),
            }) if owner == label => Err(format!("{id} is still downloading")),
            _ => Err(format!("no download {id}")),
        }
    }

    /// Downloads the attachment at `src` into the cache, reporting progress
    /// with `progress`, and keeps it as `id` for `save`.
    pub(crate) async fn download(
        &self,
        backend: &Backend,
        cache: &media::Cache,
        label: &str,
        id: &str,
        src: &str,
        progress: impl Fn(Progress),
    ) -> Result<Downloaded, String> {
        let url = url_of(src)?;
        let media = media::parse(url.path(), url.query())?;
        if !matches!(media.request.format, MediaFormat::File) {
            return Err("only whole files are saved".to_owned());
        }
        let (stop, mut stopped) = watch::channel(false);
        {
            let mut files = self.files.lock().unwrap();
            if files.contains_key(id) {
                return Err(format!("{id} is already in use"));
            }
            files.insert(
                id.to_owned(),
                Pending {
                    label: label.to_owned(),
                    state: PendingState::Running(stop),
                },
            );
        }
        let path = self
            .dir
            .join(format!("{}.part", dirac_core::util::random_id()));
        let key = match url.query() {
            Some(query) => format!("{}?{query}", url.path()),
            None => url.path().to_owned(),
        };
        let work = write_download(
            backend,
            cache,
            &key,
            &media.account,
            &media.request.source,
            &path,
            progress,
        );
        let result = tokio::select! {
            result = work => result,
            _ = stopped.wait_for(|stop| *stop) => Err("cancelled".to_owned()),
        };
        let mut files = self.files.lock().unwrap();
        // A cancel, or a reload, took it away meanwhile.
        let still_ours = matches!(
            files.get(id),
            Some(Pending { label: owner, state: PendingState::Running(_) }) if owner == label
        );
        match result {
            Ok(downloaded) if still_ours => {
                files.insert(
                    id.to_owned(),
                    Pending {
                        label: label.to_owned(),
                        state: PendingState::Ready(path),
                    },
                );
                Ok(downloaded)
            }
            outcome => {
                if still_ours {
                    files.remove(id);
                }
                let _ = std::fs::remove_file(&path);
                match outcome {
                    Ok(_) => Err("cancelled".to_owned()),
                    Err(error) => Err(error),
                }
            }
        }
    }
}

fn discard(pending: Pending) {
    match pending.state {
        PendingState::Running(stop) => {
            let _ = stop.send(true);
        }
        PendingState::Ready(path) => {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Reads a `dirac-media` address, in either form a webview gives it.
fn url_of(src: &str) -> Result<tauri::Url, String> {
    let url = tauri::Url::parse(src).map_err(|e| format!("not an address: {e}"))?;
    let native = match url.scheme() {
        s if s == crate::MEDIA_SCHEME => true,
        "http" | "https" => url
            .host_str()
            .is_some_and(|host| host.eq_ignore_ascii_case("dirac-media.localhost")),
        _ => false,
    };
    if native {
        Ok(url)
    } else {
        Err("only the app's own media addresses are downloaded".to_owned())
    }
}

/// A file being written, with what was learned on the way.
struct Writer {
    file: std::fs::File,
    /// The first bytes, which say what the file is.
    head: Vec<u8>,
    written: u64,
}

impl Writer {
    fn write(&mut self, part: &[u8]) -> Result<(), String> {
        const HEAD: usize = 64;
        if self.head.len() < HEAD {
            let more = part.len().min(HEAD - self.head.len());
            self.head.extend_from_slice(&part[..more]);
        }
        self.file
            .write_all(part)
            .map_err(|e| format!("writing the file: {e}"))?;
        self.written += part.len() as u64;
        Ok(())
    }
}

/// Writes the file at `source` into `path`: the body the media scheme
/// still holds, or a download a part at a time.
async fn write_download(
    backend: &Backend,
    cache: &media::Cache,
    key: &str,
    account: &str,
    source: &MediaSource,
    path: &Path,
    progress: impl Fn(Progress),
) -> Result<Downloaded, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("creating {parent:?}: {e}"))?;
    }
    let file = std::fs::File::create(path).map_err(|e| format!("creating a file: {e}"))?;
    let mut writer = Writer {
        file,
        head: Vec::new(),
        written: 0,
    };
    if let Some(body) = cache.get(key) {
        progress(Progress {
            received: 0,
            total: Some(body.len() as u64),
        });
        writer.write(&body)?;
    } else {
        let mut download = backend
            .download(account, source)
            .await
            .map_err(|error| error.message)?;
        let total = download.total();
        progress(Progress { received: 0, total });
        let mut reported = Instant::now();
        while let Some(part) = download.next_part().await.map_err(|e| e.message)? {
            writer.write(&part)?;
            if reported.elapsed() >= PROGRESS_EVERY {
                reported = Instant::now();
                progress(Progress {
                    received: writer.written,
                    total,
                });
            }
        }
    }
    writer
        .file
        .sync_all()
        .map_err(|e| format!("writing the file: {e}"))?;
    progress(Progress {
        received: writer.written,
        total: Some(writer.written),
    });
    Ok(Downloaded {
        size: writer.written,
        content_type: media::playable_type(&writer.head).map(str::to_owned),
    })
}

/// What `save` writes.
pub(crate) enum Content {
    /// A file `download` left in the cache.
    Downloaded(PathBuf),
    /// Bytes the page staged.
    Bytes(Vec<u8>),
}

impl Saves {
    /// The finished download `id` of the window `label`, for `save`.
    pub(crate) fn take_download(&self, label: &str, id: &str) -> Result<Content, String> {
        self.take_ready(label, id).map(Content::Downloaded)
    }
}

impl Content {
    /// Writes the content to `file`, opened for writing, and removes what
    /// waited in the cache.
    fn copy_into(self, file: &mut std::fs::File) -> std::io::Result<()> {
        match self {
            Content::Bytes(bytes) => file.write_all(&bytes)?,
            Content::Downloaded(path) => {
                let copied = std::fs::File::open(&path)
                    .and_then(|mut from| std::io::copy(&mut from, file).map(drop));
                let _ = std::fs::remove_file(&path);
                copied?;
            }
        }
        file.sync_all()
    }

    /// Puts the content at `dest`, replacing a file there (which the user
    /// agreed to in the dialog, or that was made empty for it).
    fn put_at(self, dest: &Path) -> std::io::Result<()> {
        if let Content::Downloaded(path) = &self
            && std::fs::rename(path, dest).is_ok()
        {
            return Ok(());
        }
        // Another file system, or bytes: copied.
        let mut file = std::fs::File::create(dest)?;
        let copied = self.copy_into(&mut file);
        if copied.is_err() {
            drop(file);
            let _ = std::fs::remove_file(dest);
        }
        copied
    }

    fn discard(self) {
        if let Content::Downloaded(path) = self {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Whether the Save dialog opens whatever the page asked: always on Android,
/// whose shared storage only the system's picker reaches, and on macOS.
const ALWAYS_ASK: bool = cfg!(any(
    target_os = "android",
    target_os = "ios",
    target_os = "macos"
));

/// Saves `content` under `name`: where the user picks, or in the download
/// folder. Runs the dialog and the writing off the async runtime.
pub(crate) async fn save<R: Runtime>(
    webview: &tauri::Webview<R>,
    content: Content,
    name: &str,
    destination: Destination,
) -> Result<Saved, String> {
    let name = file_name(name);
    if destination == Destination::Downloads && !ALWAYS_ASK {
        // Without a download folder in the user's settings (no XDG
        // `user-dirs.dirs` on Linux), `Downloads` in the home folder, where
        // the webview would have put it too.
        let paths = webview.path();
        let dir = paths
            .download_dir()
            .or_else(|_| paths.home_dir().map(|home| home.join("Downloads")))
            .map_err(|e| format!("no download folder: {e}"))?;
        tauri::async_runtime::spawn_blocking(move || {
            std::fs::create_dir_all(&dir)
                .map_err(|e| format!("creating the download folder: {e}"))?;
            let dest = reserve(&dir, &name).map_err(|e| format!("saving the file: {e}"))?;
            content
                .put_at(&dest)
                .map_err(|e| format!("saving the file: {e}"))?;
            Ok(Saved::Saved)
        })
        .await
        .map_err(|e| e.to_string())?
    } else {
        tracing::debug!(%name, "asking where to save");
        let Some(picked) = pick(webview, &name).await else {
            tracing::debug!(%name, "the Save dialog was closed");
            content.discard();
            return Ok(Saved::Dismissed);
        };
        tracing::debug!(%name, "saving where the user picked");
        let app = webview.app_handle().clone();
        tauri::async_runtime::spawn_blocking(move || {
            write_picked(&app, picked, content).map_err(|e| format!("saving the file: {e}"))?;
            Ok(Saved::Saved)
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

/// Opens the system's Save dialog, suggesting `name`; the place the user
/// picked, or `None` when they closed it.
async fn pick<R: Runtime>(
    webview: &tauri::Webview<R>,
    name: &str,
) -> Option<tauri_plugin_dialog::FilePath> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let dialog = webview.dialog().file().set_file_name(name);
    #[cfg(desktop)]
    let dialog = dialog.set_parent(&webview.window());
    dialog.save_file(move |picked| {
        let _ = tx.send(picked);
    });
    rx.await.ok().flatten()
}

/// Writes `content` to the place the Save dialog returned: a path, or on
/// Android a `content://` address that only the system's document provider
/// opens.
fn write_picked<R: Runtime>(
    app: &tauri::AppHandle<R>,
    picked: tauri_plugin_dialog::FilePath,
    content: Content,
) -> std::io::Result<()> {
    match picked {
        tauri_plugin_dialog::FilePath::Path(path) => content.put_at(&path),
        #[cfg(target_os = "android")]
        tauri_plugin_dialog::FilePath::Url(url) => {
            use tauri_plugin_fs::{FsExt, OpenOptions};
            let mut options = OpenOptions::new();
            options.read(false).write(true).truncate(true);
            let mut file = app
                .fs()
                .open(tauri_plugin_fs::FilePath::Url(url), options)?;
            content.copy_into(&mut file)
        }
        #[cfg(not(target_os = "android"))]
        tauri_plugin_dialog::FilePath::Url(url) => {
            let _ = app;
            let path = url
                .to_file_path()
                .map_err(|_| std::io::Error::other(format!("cannot write to {url}")))?;
            content.put_at(&path)
        }
    }
}

/// `name` as one file name: no directories, nothing a file system refuses,
/// never empty or a name that means a directory.
pub(crate) fn file_name(name: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let cleaned: String = last
        .chars()
        .map(|c| match c {
            ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let cleaned = cleaned.trim().trim_end_matches(['.', ' ']).to_owned();
    // A leading dot would hide the file.
    let cleaned = cleaned.trim_start_matches('.').to_owned();
    // Windows opens a device, not a file, for these names, whatever the
    // extension.
    let stem = cleaned.split('.').next().unwrap_or_default().trim();
    let device = matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || (stem.len() == 4
        && ["COM", "LPT"]
            .iter()
            .any(|p| stem.to_ascii_uppercase().starts_with(p))
        && stem.as_bytes()[3].is_ascii_digit());
    if cleaned.is_empty() {
        "download".to_owned()
    } else if device {
        format!("_{cleaned}")
    } else {
        cleaned
    }
}

/// Makes an empty file in `dir` named `name`, or `name (2)`, `name (3)`, ...
/// before the extension when that is taken, and answers with its path.
/// Nothing that exists is ever replaced.
fn reserve(dir: &Path, name: &str) -> std::io::Result<PathBuf> {
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], &name[dot..]),
        _ => (name, ""),
    };
    for n in 1..10_000u32 {
        let candidate = if n == 1 {
            dir.join(name)
        } else {
            dir.join(format!("{stem} ({n}){ext}"))
        };
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(_) => return Ok(candidate),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(std::io::Error::other("too many files of that name"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir() -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("dirac-save-{}", dirac_core::util::random_id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_name_names_one_file() {
        assert_eq!(file_name("report.pdf"), "report.pdf");
        assert_eq!(file_name("../../.bashrc"), "bashrc");
        assert_eq!(file_name("C:\\Windows\\evil.exe"), "evil.exe");
        assert_eq!(file_name("/etc/passwd"), "passwd");
        assert_eq!(file_name(".."), "download");
        assert_eq!(file_name(""), "download");
        assert_eq!(file_name("a/"), "download");
        assert_eq!(file_name("what?.txt"), "what_.txt");
        assert_eq!(file_name("line\nbreak.txt"), "line_break.txt");
        assert_eq!(file_name("trailing. . "), "trailing");
        assert_eq!(file_name("NUL"), "_NUL");
        assert_eq!(file_name("con.txt"), "_con.txt");
        assert_eq!(file_name("COM1.log"), "_COM1.log");
        assert_eq!(file_name("console.txt"), "console.txt");
        assert_eq!(file_name("COMPANY.txt"), "COMPANY.txt");
    }

    #[test]
    fn the_download_folder_never_loses_a_file() {
        let dir = dir();
        std::fs::write(dir.join("photo.jpg"), b"older").unwrap();
        let second = reserve(&dir, "photo.jpg").unwrap();
        assert_eq!(second, dir.join("photo (2).jpg"));
        let third = reserve(&dir, "photo.jpg").unwrap();
        assert_eq!(third, dir.join("photo (3).jpg"));
        Content::Bytes(b"newer".to_vec()).put_at(&second).unwrap();
        assert_eq!(std::fs::read(dir.join("photo.jpg")).unwrap(), b"older");
        assert_eq!(std::fs::read(&second).unwrap(), b"newer");
        assert_eq!(reserve(&dir, "notes").unwrap(), dir.join("notes"));
        assert_eq!(reserve(&dir, "notes").unwrap(), dir.join("notes (2)"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_download_moves_into_place_and_leaves_nothing_behind() {
        let dir = dir();
        let cached = dir.join("cache.part");
        std::fs::write(&cached, b"downloaded").unwrap();
        let dest = dir.join("out.bin");
        std::fs::write(&dest, b"replaced by the user's choice").unwrap();
        Content::Downloaded(cached.clone()).put_at(&dest).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"downloaded");
        assert!(!cached.exists());

        let cached = dir.join("again.part");
        std::fs::write(&cached, b"copied").unwrap();
        let mut file = std::fs::File::create(dir.join("copy.bin")).unwrap();
        Content::Downloaded(cached.clone())
            .copy_into(&mut file)
            .unwrap();
        assert_eq!(std::fs::read(dir.join("copy.bin")).unwrap(), b"copied");
        assert!(!cached.exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn downloads_are_the_asking_window_s_alone() {
        let dir = dir();
        let saves = Saves::new(dir.join("downloads"));
        std::fs::create_dir_all(dir.join("downloads")).unwrap();
        let path = dir.join("downloads").join("a.part");
        std::fs::write(&path, b"x").unwrap();
        saves.files.lock().unwrap().insert(
            "dl-1".to_owned(),
            Pending {
                label: "main".to_owned(),
                state: PendingState::Ready(path.clone()),
            },
        );
        assert!(saves.take_ready("other", "dl-1").is_err());
        saves.cancel("other", "dl-1");
        assert!(path.exists());
        assert_eq!(saves.take_ready("main", "dl-1").unwrap(), path);
        assert!(saves.take_ready("main", "dl-1").is_err());

        saves.files.lock().unwrap().insert(
            "dl-2".to_owned(),
            Pending {
                label: "main".to_owned(),
                state: PendingState::Ready(path.clone()),
            },
        );
        saves.drop_window("main");
        assert!(!path.exists());
        assert!(saves.files.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn only_the_app_s_media_addresses_are_downloaded() {
        assert!(url_of("dirac-media://localhost/%40a%3Ab/download/b/c").is_ok());
        assert!(url_of("http://dirac-media.localhost/%40a%3Ab/download/b/c").is_ok());
        assert!(url_of("https://example.org/_matrix/media/v3/download/b/c").is_err());
        assert!(url_of("file:///etc/passwd").is_err());
    }
}
