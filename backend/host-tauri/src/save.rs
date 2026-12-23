//! Saving files where the user chose to: an attachment, downloaded by the
//! backend, or bytes the page made itself (a key export, a recovery key).
//!
//! The page never names a place on disk. It saves an attachment in three
//! steps, all on one handle that this code makes up:
//!
//! - `begin_download` checks the attachment's `dirac-media` address (or
//!   takes the address of a file a message links to outside Matrix, which
//!   the backend fetches under its connection rules, without a token) and
//!   answers with a new handle, unguessable and good for the window's
//!   current connection and the account's current session only.
//! - `download` fetches the attachment from the homeserver into a file of
//!   the app's cache, a part at a time, decrypted when the address is an
//!   encrypted one. Progress arrives on a channel. The answer says how large
//!   the file is and what it looks like, from which the page makes up its
//!   name.
//! - `save` puts that file under the name the page gives, either where the
//!   user picks in the system's Save dialog (opened here, never by the page)
//!   or in the download folder. The name is only a suggestion to the dialog,
//!   and only a file name in the download folder.
//!
//! `cancel_save` stops the operation of a handle at any step, through the
//! end of the save. A handle serves one operation and is gone after it.
//!
//! Every write goes to a destination the system's picker returned to this
//! code in the same call, or into the download folder under a name that did
//! not exist: a file there is published with an operation that never
//! replaces anything. A file the user chose to replace is replaced only once
//! the new one is complete. On macOS and Android the dialog always opens.
//!
//! A downloaded file waits in the cache, readable by the user alone, only
//! while its handle lives: the save, a cancel, a reload or the window's end,
//! or the end of the account's session removes it, and what an earlier run
//! left there goes when the app starts.

use std::{
    collections::HashMap,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use dirac_core::{
    Backend, Session,
    media_http::{NOT_A_PICTURE, PICTURE_HEAD, picture_kind},
};
use matrix_sdk::{media::MediaFormat, ruma::events::room::MediaSource};
use serde::{Deserialize, Serialize};
use tauri::{Manager, Runtime};
use tokio::sync::watch;

use crate::media;

/// How often progress is reported at most.
const PROGRESS_EVERY: Duration = Duration::from_millis(100);
/// The longest file name written, in bytes: below the 255 of common file
/// systems, with room for a " (9999)" the download folder may add.
const NAME_BYTES: usize = 240;
/// The longest extension kept whole when a name is cut.
const EXTENSION_BYTES: usize = 32;

/// The window connection that made a handle: its webview's label and the
/// number `connect` gave the page.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Owner {
    pub label: String,
    pub connection: u64,
}

/// A file of the cache that is removed when this is dropped, whatever
/// happens to the operation that made it, unless it was moved away.
pub(crate) struct Part {
    path: PathBuf,
    /// A handle to the file, through which its access is set before it is
    /// published: the path is never opened again for that. Nothing
    /// reads it on Windows, where no access is set.
    #[cfg_attr(not(unix), allow(dead_code))]
    file: std::fs::File,
    /// The extension the saved file takes whatever name the page gives:
    /// that of the picture a linked download turned out to be.
    extension: Option<&'static str>,
    /// Where the user picked to save it, when the Save dialog came before
    /// the download ([`picked_first`]).
    picked: Option<tauri_plugin_dialog::FilePath>,
}

impl Drop for Part {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// The operations on their way to the user, by handle.
pub(crate) struct Saves {
    /// Where downloads wait (in the app's cache).
    dir: PathBuf,
    ops: Mutex<HashMap<String, Op>>,
    /// The temporary files this run's saves make beside a picked place.
    journal: crate::unfinished::Journal,
}

struct Op {
    owner: Owner,
    /// Sending `true` stops the operation, at whatever step it is.
    stop: watch::Sender<bool>,
    step: Step,
}

/// What a download fetches.
enum Source {
    /// An attachment of an account, from its homeserver.
    Matrix {
        account: String,
        source: MediaSource,
    },
    /// A file a message links to, outside Matrix (the picture of a link
    /// preview or a gallery), at this address, which the page could not
    /// read itself.
    Linked(String),
}

enum Step {
    /// Made by `begin_download`, not started.
    Begun {
        source: Source,
        declared: Option<u64>,
    },
    Downloading,
    /// Downloaded into this file.
    Ready(Part),
    /// `save` has the file.
    Saving,
}

/// What `download` reports while it runs.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Progress {
    pub received: u64,
    /// The size of the file, when the homeserver or the event says.
    pub total: Option<u64>,
}

/// A finished download.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Downloaded {
    pub size: u64,
    /// What the file is, when it is a picture, a sound or a video.
    pub content_type: Option<String>,
    /// The user closed the Save dialog that came first ([`picked_first`]):
    /// nothing was downloaded.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub dismissed: bool,
}

/// Whether the Save dialog comes before the download of `source`: for every
/// linked picture. Only the user picks a place in that dialog, so the
/// backend fetches a linked picture as the user's own Save
/// ([`dirac_core::LinkedAsk::ByTheUsersSave`]: plain http, their own network
/// and device included, as v1.9.3 saved it) only once they did, never what
/// a page asks for on its own. iOS asks with the file in hand
/// (`ios::share`), so there a linked picture is fetched only from where the
/// app itself may.
fn picked_first(source: &Source) -> bool {
    matches!(source, Source::Linked(_)) && !cfg!(target_os = "ios")
}

/// The name the Save dialog suggests for a linked picture: the last part
/// of its address's path.
fn linked_name(url: &str) -> String {
    let stem = tauri::Url::parse(url)
        .ok()
        .and_then(|url| {
            url.path_segments()
                .and_then(|mut segments| segments.next_back().map(str::to_owned))
        })
        .map(|segment| {
            percent_encoding::percent_decode_str(&segment)
                .decode_utf8_lossy()
                .into_owned()
        })
        .unwrap_or_default();
    if stem.trim().is_empty() {
        "image".to_owned()
    } else {
        file_name(&stem)
    }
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

const CANCELLED: &str = "cancelled";

impl Saves {
    pub(crate) fn new(dir: PathBuf) -> Arc<Self> {
        let journal =
            crate::unfinished::Journal::new(dir.with_file_name("unfinished-saves"), new_handle());
        Arc::new(Self {
            dir,
            ops: Mutex::new(HashMap::new()),
            journal,
        })
    }

    /// Removes whatever an earlier run left in the cache, and the
    /// temporary files beside a picked place that a save it did not finish
    /// left (see [`Content::replace_at`]).
    pub(crate) fn clean(&self) {
        let _ = std::fs::remove_dir_all(&self.dir);
        self.journal.clean();
    }

    /// Ends every operation of a window: a reload or its end.
    pub(crate) fn drop_window(&self, label: &str) {
        let gone: Vec<Op> = {
            let mut ops = self.ops.lock().unwrap();
            let handles: Vec<String> = ops
                .iter()
                .filter(|(_, op)| op.owner.label == label)
                .map(|(handle, _)| handle.clone())
                .collect();
            handles.iter().filter_map(|h| ops.remove(h)).collect()
        };
        gone.into_iter().for_each(end);
    }

    /// Ends an operation, whoever made it (its session ended).
    fn end_handle(&self, handle: &str) {
        let op = self.ops.lock().unwrap().remove(handle);
        if let Some(op) = op {
            end(op);
        }
    }

    /// Stops the operation of `handle` at whatever step it is. A file it
    /// downloaded is removed; a save under way stops before the file is in
    /// place, or reports what it left behind.
    pub(crate) fn cancel(&self, owner: &Owner, handle: &str) {
        let op = {
            let mut ops = self.ops.lock().unwrap();
            match ops.get(handle) {
                Some(op) if op.owner == *owner => ops.remove(handle),
                _ => None,
            }
        };
        if let Some(op) = op {
            end(op);
        }
    }

    /// Checks the attachment at `src` and makes a handle to download it
    /// with, for the window connection `owner` and the account's current
    /// session. When the session ends, so does the operation.
    pub(crate) fn begin(
        self: &Arc<Self>,
        backend: &Backend,
        owner: Owner,
        src: &str,
        declared: Option<u64>,
    ) -> Result<String, String> {
        if let Some(linked) = linked(src) {
            let handle = new_handle();
            let (stop, _) = watch::channel(false);
            self.ops.lock().unwrap().insert(
                handle.clone(),
                Op {
                    owner,
                    stop,
                    step: Step::Begun {
                        source: Source::Linked(linked),
                        declared,
                    },
                },
            );
            return Ok(handle);
        }
        let url = url_of(src)?;
        let media = media::parse(url.path(), url.query())?;
        if !matches!(media.request.format, MediaFormat::File) {
            return Err("only whole files are saved".to_owned());
        }
        let session = backend
            .session(&media.account)
            .ok_or_else(|| format!("{} is not logged in", media.account))?;
        let handle = new_handle();
        let (stop, stopped) = watch::channel(false);
        self.ops.lock().unwrap().insert(
            handle.clone(),
            Op {
                owner,
                stop,
                step: Step::Begun {
                    source: Source::Matrix {
                        account: media.account,
                        source: media.request.source,
                    },
                    declared,
                },
            },
        );
        self.watch_session(handle.clone(), session, stopped);
        Ok(handle)
    }

    /// Ends the operation `handle` when `session` ends, unless the
    /// operation ended first.
    fn watch_session(
        self: &Arc<Self>,
        handle: String,
        session: Session,
        mut stopped: watch::Receiver<bool>,
    ) {
        let saves = Arc::downgrade(self);
        tauri::async_runtime::spawn(async move {
            tokio::select! {
                _ = session.ended() => {
                    if let Some(saves) = saves.upgrade() {
                        tracing::debug!("a session ended: its download goes");
                        saves.end_handle(&handle);
                    }
                }
                // Stopped, or the operation is over (its sender dropped).
                _ = stopped.wait_for(|stop| *stop) => {}
            }
        });
    }

    /// Takes the operation `handle` from `from` to `to`, when `owner` made
    /// it and it is at that step. Answers the step it left and the signal
    /// that stops it.
    fn advance(
        &self,
        owner: &Owner,
        handle: &str,
        from: fn(&Step) -> bool,
        to: Step,
    ) -> Result<(Step, watch::Receiver<bool>), String> {
        let mut ops = self.ops.lock().unwrap();
        match ops.get_mut(handle) {
            Some(op) if op.owner == *owner && from(&op.step) => {
                let left = std::mem::replace(&mut op.step, to);
                Ok((left, op.stop.subscribe()))
            }
            Some(op) if op.owner == *owner => Err(format!("{handle} is not ready for that")),
            _ => Err(format!("no download {handle}")),
        }
    }

    /// Downloads the attachment of `handle` into the cache, reporting
    /// progress with `progress`, and keeps it for `save`.
    pub(crate) async fn download<R: Runtime>(
        &self,
        webview: &tauri::Webview<R>,
        backend: &Backend,
        owner: &Owner,
        handle: &str,
        progress: impl Fn(Progress),
    ) -> Result<Downloaded, String> {
        let (begun, mut stopped) = self.advance(
            owner,
            handle,
            |s| matches!(s, Step::Begun { .. }),
            Step::Downloading,
        )?;
        let Step::Begun { source, declared } = begun else {
            unreachable!()
        };
        let picked = if picked_first(&source) {
            let Source::Linked(url) = &source else {
                unreachable!()
            };
            let suggested = linked_name(url);
            let picked = tokio::select! {
                picked = pick(webview, &suggested) => picked,
                _ = stopped.wait_for(|stop| *stop) => None,
            };
            match picked {
                Some(picked) => Some(picked),
                None => {
                    if let Some(op) = self.ops.lock().unwrap().remove(handle) {
                        end(op);
                    }
                    return Ok(Downloaded {
                        size: 0,
                        content_type: None,
                        dismissed: true,
                    });
                }
            }
        } else {
            None
        };
        let (mut part, file) = self.new_part().map_err(|e| format!("making a file: {e}"))?;
        part.picked = picked;
        let user_picked = part.picked.is_some();
        let work = write_download(backend, &source, declared, file, progress, user_picked);
        let result = tokio::select! {
            result = work => result,
            _ = stopped.wait_for(|stop| *stop) => Err(CANCELLED.to_owned()),
        };
        let mut ops = self.ops.lock().unwrap();
        match (result, ops.get_mut(handle)) {
            (Ok((downloaded, extension)), Some(op))
                if op.owner == *owner && matches!(op.step, Step::Downloading) =>
            {
                part.extension = extension;
                op.step = Step::Ready(part);
                Ok(downloaded)
            }
            // A cancel, a reload or the session's end took it meanwhile.
            (Ok(_), _) => Err(CANCELLED.to_owned()),
            (Err(error), _) => {
                if let Some(op) = ops.remove(handle) {
                    end(op);
                }
                Err(error)
            }
        }
    }

    /// Saves the download of `handle` as `name`.
    pub(crate) async fn save_download<R: Runtime>(
        &self,
        webview: &tauri::Webview<R>,
        owner: &Owner,
        handle: &str,
        name: &str,
        destination: Destination,
    ) -> Result<Saved, String> {
        let (ready, stopped) =
            self.advance(owner, handle, |s| matches!(s, Step::Ready(_)), Step::Saving)?;
        let Step::Ready(mut part) = ready else {
            unreachable!()
        };
        let name = match part.extension {
            Some(extension) => with_extension(name, extension),
            None => name.to_owned(),
        };
        // The user picked the place before the download: no second dialog.
        if let Some(picked) = part.picked.take() {
            let app = webview.app_handle().clone();
            let result = tauri::async_runtime::spawn_blocking(move || {
                write_picked(&app, picked, Content::Downloaded(part), &stopped)?;
                Ok(Saved::Saved)
            })
            .await
            .map_err(|e| e.to_string())
            .and_then(|saved| saved);
            self.ops.lock().unwrap().remove(handle);
            return result;
        }
        let result = save(
            webview,
            Content::Downloaded(part),
            &name,
            destination,
            stopped,
        )
        .await;
        // The handle is spent, whatever came of it.
        self.ops.lock().unwrap().remove(handle);
        result
    }

    /// A new file in the cache, readable and writable by the user alone.
    fn new_part(&self) -> std::io::Result<(Part, std::fs::File)> {
        private_dir(&self.dir)?;
        let path = self.dir.join(format!("{}.part", new_handle()));
        let file = private_file(&path)?;
        let kept = file.try_clone()?;
        Ok((
            Part {
                path,
                file: kept,
                extension: None,
                picked: None,
            },
            file,
        ))
    }
}

/// A handle no page can guess: 128 random bits.
pub(crate) fn new_handle() -> String {
    format!(
        "{}{}",
        dirac_core::util::random_id(),
        dirac_core::util::random_id()
    )
}

/// Stops an operation, and removes what it downloaded.
fn end(op: Op) {
    let _ = op.stop.send(true);
    drop(op.step);
}

/// Makes `dir`, readable by the user alone on Unix. On Windows it takes
/// the access its parent passes on (for the app's own data, the user's).
pub(crate) fn private_dir(dir: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        builder.mode(0o700);
        builder.create(dir)?;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
    }
    #[cfg(not(unix))]
    builder.create(dir)
}

/// Makes a new file at `path`, readable and writable by the user alone on
/// Unix. On Windows it takes the access its folder passes on.
pub(crate) fn private_file(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

/// Makes a new file at `path` for the user, with the access a new file of
/// theirs gets (the usual mode less their umask), or, for a secret, readable
/// and writable by them alone. The mode is given when the file is made, so
/// that the umask applies and nothing is changed afterwards. On Windows
/// `secret` changes nothing: the file takes the access its folder passes on.
fn new_file(path: &Path, secret: bool) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(if secret { 0o600 } else { 0o666 });
    }
    #[cfg(not(unix))]
    let _ = secret;
    options.open(path)
}

/// The mode a new file of the user's gets: the usual one less their umask,
/// found by making a file in `dir` (the app's own, private folder) and
/// asking it, since the umask cannot be read without changing it.
#[cfg(unix)]
fn usual_mode(dir: &Path) -> std::io::Result<u32> {
    use std::os::unix::fs::PermissionsExt;
    let probe = dir.join(format!(".{}.mode", new_handle()));
    let file = new_file(&probe, false)?;
    let mode = file.metadata().map(|m| m.permissions().mode() & 0o777);
    drop(file);
    let _ = std::fs::remove_file(&probe);
    mode
}

/// Gives the file of `handle` the access `mode`, through that handle.
#[cfg(unix)]
fn set_mode(handle: &std::fs::File, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    handle.set_permissions(std::fs::Permissions::from_mode(mode))
}

/// The mode of the file at `path`, if there is one: what a file that
/// replaces it keeps.
#[cfg(unix)]
fn mode_of(path: &Path) -> Option<u32> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .ok()
        .map(|m| m.permissions().mode() & 0o7777)
}

/// Reads a `dirac-media` address, in either form a webview gives it.
/// The address of `src` when it is a file a message links to outside
/// Matrix: an http(s) address that is not one of the app's own media.
fn linked(src: &str) -> Option<String> {
    let url = tauri::Url::parse(src.trim()).ok()?;
    let web = matches!(url.scheme(), "http" | "https");
    let own = url
        .host_str()
        .is_some_and(|host| host.eq_ignore_ascii_case("dirac-media.localhost"));
    (web && url.host().is_some() && !own).then(|| url.to_string())
}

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

/// How many first bytes are kept to tell what a file is.
const HEAD: usize = PICTURE_HEAD;

/// A file being written, with what was learned on the way.
struct Writer {
    file: std::fs::File,
    /// The first bytes, which say what the file is.
    head: Vec<u8>,
    written: u64,
}

impl Writer {
    fn write(&mut self, part: &[u8]) -> Result<(), String> {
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

/// Downloads the file of `source` into `part`, a part at a time.
async fn write_download(
    backend: &Backend,
    source: &Source,
    declared: Option<u64>,
    file: std::fs::File,
    progress: impl Fn(Progress),
    user_picked: bool,
) -> Result<(Downloaded, Option<&'static str>), String> {
    let asked = if user_picked {
        dirac_core::LinkedAsk::ByTheUsersSave
    } else {
        dirac_core::LinkedAsk::ByTheApp
    };
    let linked = matches!(source, Source::Linked(_));
    let mut writer = Writer {
        file,
        head: Vec::new(),
        written: 0,
    };
    let mut download = match source {
        Source::Matrix { account, source } => backend.download(account, source, declared).await,
        Source::Linked(url) => backend.download_linked(url, asked).await,
    }
    .map_err(|error| error.message)?;
    let total = download.total();
    progress(Progress { received: 0, total });
    let mut reported = Instant::now();
    while let Some(bytes) = download.next_part().await.map_err(|e| e.message)? {
        writer.write(&bytes)?;
        // A linked file is refused as soon as its first bytes show it is not
        // a picture.
        if linked && writer.head.len() >= HEAD && picture_kind(&writer.head).is_none() {
            return Err(NOT_A_PICTURE.to_owned());
        }
        if reported.elapsed() >= PROGRESS_EVERY {
            reported = Instant::now();
            progress(Progress {
                received: writer.written,
                total,
            });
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
    let (content_type, extension) = if linked {
        let (mime, extension) = picture_kind(&writer.head).ok_or(NOT_A_PICTURE)?;
        (Some(mime.to_owned()), Some(extension))
    } else {
        (media::playable_type(&writer.head).map(str::to_owned), None)
    };
    Ok((
        Downloaded {
            size: writer.written,
            content_type,
            dismissed: false,
        },
        extension,
    ))
}

/// `name` with `extension` in place of its own.
fn with_extension(name: &str, extension: &str) -> String {
    let (stem, _) = split_extension(name.trim());
    let stem = if stem.is_empty() { "image" } else { stem };
    format!("{stem}.{extension}")
}

/// What `save` writes.
pub(crate) enum Content {
    /// A file `download` left in the cache.
    Downloaded(Part),
    /// Bytes the page staged.
    Bytes(Vec<u8>),
    /// Bytes the page staged as a secret (a recovery key, exported keys):
    /// saved readable by the user alone on Linux and macOS (see
    /// [`new_file`]; through Android's document picker the provider decides).
    Secret(Vec<u8>),
}

/// How much is copied between two looks at the stop signal.
const COPY_PART: usize = 1024 * 1024;

impl Content {
    fn is_secret(&self) -> bool {
        matches!(self, Content::Secret(_))
    }

    /// Whether the saved file is marked as downloaded from the internet:
    /// everything the page saves comes from a message (an attachment, a
    /// linked picture, a PDF) but a secret, which the app made itself.
    fn came_from_the_internet(&self) -> bool {
        !self.is_secret()
    }

    /// Writes the content to `file` and makes it durable, unless `stopped`
    /// says to stop first.
    fn copy_into(
        &self,
        file: &mut std::fs::File,
        stopped: &watch::Receiver<bool>,
    ) -> std::io::Result<()> {
        let is_stopped = || {
            if *stopped.borrow() {
                Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    CANCELLED,
                ))
            } else {
                Ok(())
            }
        };
        match self {
            Content::Bytes(bytes) | Content::Secret(bytes) => {
                for chunk in bytes.chunks(COPY_PART) {
                    is_stopped()?;
                    file.write_all(chunk)?;
                }
            }
            Content::Downloaded(part) => {
                let mut from = std::fs::File::open(&part.path)?;
                let mut buffer = vec![0; COPY_PART];
                loop {
                    is_stopped()?;
                    let read = from.read(&mut buffer)?;
                    if read == 0 {
                        break;
                    }
                    file.write_all(&buffer[..read])?;
                }
            }
        }
        is_stopped()?;
        file.sync_all()
    }

    /// Puts the content in `dir` under `name`, or `name (2)`, `name (3)`, ...
    /// when that is taken, and answers with its path. Nothing that exists is
    /// ever replaced, and a link at the name is never followed: a download is
    /// linked into place (which fails if the name exists), and anything else
    /// is written through the handle that created the file.
    fn put_new(
        self,
        dir: &Path,
        name: &str,
        stopped: &watch::Receiver<bool>,
    ) -> std::io::Result<PathBuf> {
        // A download is linked into place as it is: it gets the access of a
        // new file of the user's first.
        #[cfg(unix)]
        if let Content::Downloaded(part) = &self {
            let cache = part.path.parent().unwrap_or(dir);
            set_mode(&part.file, usual_mode(cache)?)?;
        }
        let mut linking = matches!(self, Content::Downloaded(_));
        for candidate in candidates(dir, name) {
            if *stopped.borrow() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    CANCELLED,
                ));
            }
            if linking && let Content::Downloaded(part) = &self {
                match std::fs::hard_link(&part.path, &candidate) {
                    // The cache's name goes when `self` is dropped.
                    Ok(()) => {
                        published_sync(dir);
                        return Ok(candidate);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    // Another file system, or one without links: copied.
                    Err(_) => linking = false,
                }
            }
            let mut file = match new_file(&candidate, self.is_secret()) {
                Ok(file) => file,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
            };
            let written = self.copy_into(&mut file, stopped);
            return match written {
                Ok(()) => {
                    published_sync(dir);
                    Ok(candidate)
                }
                Err(e) => {
                    // The file was made here a moment ago, for this.
                    drop(file);
                    let _ = std::fs::remove_file(&candidate);
                    Err(e)
                }
            };
        }
        Err(std::io::Error::other("too many files of that name"))
    }

    /// Puts the content at `dest`, which the user picked, replacing a file
    /// there only once the new one is complete: a download is moved into
    /// place, anything else is written to a new file beside `dest` first.
    /// A failure leaves `dest` as it was. Once this answers, the file is on
    /// disk, and except on Windows (see [`sync_dir`]) so is its name. A
    /// temporary file beside `dest` is noted in
    /// `journal` until it is in place or gone, so that one an end of the
    /// app left behind goes when the app next starts.
    fn replace_at(
        self,
        dest: &Path,
        stopped: &watch::Receiver<bool>,
        journal: Option<&crate::unfinished::Journal>,
    ) -> std::io::Result<()> {
        let interrupted = || std::io::Error::new(std::io::ErrorKind::Interrupted, CANCELLED);
        #[cfg(unix)]
        let secret = self.is_secret();
        // The new file keeps the access of the one it replaces; a secret is
        // the user's alone whatever it replaces.
        #[cfg(unix)]
        let keep = if secret { Some(0o600) } else { mode_of(dest) };
        if let Content::Downloaded(part) = &self {
            #[cfg(unix)]
            {
                let mode = match keep {
                    Some(mode) => mode,
                    None => usual_mode(part.path.parent().unwrap_or(Path::new(".")))?,
                };
                set_mode(&part.file, mode)?;
            }
            if *stopped.borrow() {
                return Err(interrupted());
            }
            if std::fs::rename(&part.path, dest).is_ok() {
                published_sync(dest.parent().unwrap_or(Path::new(".")));
                return Ok(());
            }
        }
        // Another file system, or bytes: a complete copy beside it first.
        let dir = dest
            .parent()
            .ok_or_else(|| std::io::Error::other("no folder to save in"))?;
        let handle = new_handle();
        let name = temporary_name(&handle);
        let temporary = dir.join(&name);
        let note = journal
            .map(|journal| {
                journal
                    .begin(&handle, dir, &name)
                    .map(|note| (journal, note))
            })
            .transpose()?;
        let forget = |note: Option<(&crate::unfinished::Journal, PathBuf)>| {
            if let Some((journal, note)) = note {
                journal.done(&note);
            }
        };
        // The user's alone until it is complete and in place.
        let mut file = match new_file(&temporary, true) {
            Ok(file) => file,
            Err(e) => {
                forget(note);
                return Err(e);
            }
        };
        if let Some((journal, note_path)) = &note
            && let Err(e) = journal.made(note_path, &file)
        {
            drop(file);
            let _ = std::fs::remove_file(&temporary);
            journal.done(note_path);
            return Err(e);
        }
        // Then the access of the file it replaces, or of a new file of the
        // user's.
        #[cfg(unix)]
        let published = |file: &std::fs::File| match keep {
            _ if secret => Ok(()),
            Some(mode) => set_mode(file, mode),
            // Found in the journal's own folder, never in the user's.
            None => set_mode(
                file,
                usual_mode(&match journal {
                    Some(journal) => journal.folder()?,
                    None => dir.to_owned(),
                })?,
            ),
        };
        #[cfg(not(unix))]
        let published = |_: &std::fs::File| Ok(());
        let written = self
            .copy_into(&mut file, stopped)
            .and_then(|()| published(&file))
            .and_then(|()| {
                if *stopped.borrow() {
                    Err(interrupted())
                } else {
                    std::fs::rename(&temporary, dest)
                }
            });
        if written.is_err() {
            drop(file);
            let _ = std::fs::remove_file(&temporary);
        } else {
            published_sync(dir);
        }
        // Renamed or removed: nothing to clean up after.
        forget(note);
        written
    }
}

/// The name of the temporary file a save of `handle` makes beside the
/// place the user picked.
pub(crate) fn temporary_name(handle: &str) -> String {
    format!(".{handle}.dirac-part")
}

/// Makes what was put in `dir` (a new name, a rename) last through a crash
/// of the system: a file's own sync does not cover its name.
///
/// On Windows this does nothing: a folder cannot be opened there to be
/// synced without a handle std does not make, so a name put there in the
/// moment before a crash of the system may be lost.
pub(crate) fn sync_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg(test)]
    if tests::FAIL_SYNC.get() {
        return Err(std::io::Error::other("the folder could not be synced"));
    }
    #[cfg(unix)]
    std::fs::File::open(dir)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

/// Syncs `dir` after a file was put there under its name. The file is
/// saved by then whatever this does, so a failure is logged, never
/// reported as a failed save.
fn published_sync(dir: &Path) {
    if let Err(e) = sync_dir(dir) {
        tracing::warn!(dir = %dir.display(), "the saved file's folder could not be synced: {e}");
    }
}

/// The names `put_new` tries, in order.
fn candidates<'a>(dir: &'a Path, name: &'a str) -> impl Iterator<Item = PathBuf> + 'a {
    let (stem, ext) = split_extension(name);
    (1..10_000u32).map(move |n| {
        if n == 1 {
            dir.join(name)
        } else {
            dir.join(format!("{stem} ({n}){ext}"))
        }
    })
}

/// A name's stem and its extension (with its dot, or empty).
fn split_extension(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], &name[dot..]),
        _ => (name, ""),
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
/// folder. Runs the dialog and the writing off the async runtime, and stops
/// before the file is in place when `stopped` says so.
pub(crate) async fn save<R: Runtime>(
    webview: &tauri::Webview<R>,
    content: Content,
    name: &str,
    destination: Destination,
    stopped: watch::Receiver<bool>,
) -> Result<Saved, String> {
    let name = file_name(name);
    #[cfg(target_os = "ios")]
    if ALWAYS_ASK {
        return save_shared(webview, content, name, stopped).await;
    }
    if destination == Destination::Downloads && !ALWAYS_ASK {
        let dir = download_folder(webview)?;
        tauri::async_runtime::spawn_blocking(move || {
            std::fs::create_dir_all(&dir)
                .map_err(|e| format!("creating the download folder: {e}"))?;
            let mark = content.came_from_the_internet();
            let path = content
                .put_new(&dir, &name, &stopped)
                .map_err(|e| failure("saving the file", e))?;
            if mark {
                mark_from_the_internet(&path);
            }
            Ok(Saved::Saved)
        })
        .await
        .map_err(|e| e.to_string())?
    } else {
        tracing::debug!(%name, "asking where to save");
        let Some(picked) = pick(webview, &name).await else {
            tracing::debug!(%name, "the Save dialog was closed");
            return Ok(Saved::Dismissed);
        };
        if *stopped.borrow() {
            return Err(CANCELLED.to_owned());
        }
        tracing::debug!(%name, "saving where the user picked");
        let app = webview.app_handle().clone();
        tauri::async_runtime::spawn_blocking(move || {
            write_picked(&app, picked, content, &stopped)?;
            Ok(Saved::Saved)
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

/// Hands `content` to iOS as a file called `name`, for the user to put among
/// their photos, in Files or in another app. The file goes once they have.
#[cfg(target_os = "ios")]
async fn save_shared<R: Runtime>(
    webview: &tauri::Webview<R>,
    content: Content,
    name: String,
    stopped: watch::Receiver<bool>,
) -> Result<Saved, String> {
    /// The folder of one file, removed with it.
    struct Folder(PathBuf);
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let kept = webview.state::<crate::HostState>().saves.dir.clone();
    let folder = Folder(kept.join(new_handle()));
    let dir = folder.0.clone();
    let path = tauri::async_runtime::spawn_blocking(move || {
        private_dir(&dir)
            .and_then(|()| content.put_new(&dir, &name, &stopped))
            .map_err(|e| failure("saving the file", e))
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(if crate::ios::share(&path).await? {
        Saved::Saved
    } else {
        Saved::Dismissed
    })
}

/// What Windows reads from a file's `Zone.Identifier` stream to know that it
/// came from the internet (zone 3), and to ask before it runs: the "Mark of
/// the Web" the webview's own downloads carried in earlier versions.
#[cfg_attr(not(windows), allow(dead_code))]
const FROM_THE_INTERNET: &str = "[ZoneTransfer]\r\nZoneId=3\r\n";

/// The name of the `Zone.Identifier` stream of the file at `path`.
#[cfg_attr(not(windows), allow(dead_code))]
fn zone_stream(path: &Path) -> std::ffi::OsString {
    let mut stream = path.as_os_str().to_owned();
    stream.push(":Zone.Identifier");
    stream
}

/// Marks a saved file as downloaded from the internet, on Windows. A file
/// system without streams (FAT) keeps no mark, which is logged; the file is
/// saved all the same.
fn mark_from_the_internet(path: &Path) {
    #[cfg(windows)]
    if let Err(error) = std::fs::write(zone_stream(path), FROM_THE_INTERNET) {
        tracing::warn!(
            path = %path.display(),
            %error,
            "could not mark a saved file as downloaded from the internet"
        );
    }
    #[cfg(not(windows))]
    let _ = path;
}

/// The message of a failed save: `cancelled` for a cancel, so the page
/// shows it as one.
fn failure(what: &str, error: std::io::Error) -> String {
    if error.kind() == std::io::ErrorKind::Interrupted && error.to_string() == CANCELLED {
        CANCELLED.to_owned()
    } else {
        format!("{what}: {error}")
    }
}

/// Where the user last saved a file with the Save dialog, for the next one
/// to open there, after a restart too. Left to itself each system does
/// something else: on Windows the first dialog, and on Linux every one,
/// opens in the folder the app was started from.
#[cfg(desktop)]
pub(crate) struct LastFolder(
    /// The file that keeps it, in the app's data.
    pub PathBuf,
);

#[cfg(desktop)]
impl LastFolder {
    fn get(&self) -> Option<PathBuf> {
        let kept = std::fs::read(&self.0).ok()?;
        let folder = PathBuf::from(serde_json::from_slice::<String>(&kept).ok()?);
        folder.is_absolute().then_some(folder)
    }

    /// Keeps the folder of `saved`. A failure costs only the memory of it.
    fn keep(&self, saved: &Path) {
        // The dialog takes no folder whose name is not Unicode.
        let Some(folder) = saved.parent().and_then(Path::to_str) else {
            return;
        };
        if self.get().as_deref() == Some(Path::new(folder)) {
            return;
        }
        let kept = serde_json::to_vec(folder)
            .map_err(std::io::Error::from)
            .and_then(|kept| crate::notifier::ledger::write_private(&self.0, &kept));
        if let Err(error) = kept {
            tracing::warn!(%error, "the folder of the last save was not kept");
        }
    }
}

/// How long a folder may take to say that it is there: one on a drive of the
/// network that is away can take half a minute.
#[cfg(desktop)]
const FOLDER_ANSWERS: Duration = Duration::from_secs(1);

/// The first of `folders` that is there.
#[cfg(desktop)]
async fn first_there(folders: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    for folder in folders {
        // The dialog of macOS opens elsewhere by itself when the folder is
        // gone, and looking at a folder of the user may ask them for it.
        if cfg!(target_os = "macos") {
            return Some(folder);
        }
        let asked = folder.clone();
        let there = tauri::async_runtime::spawn_blocking(move || asked.is_dir());
        if matches!(
            tokio::time::timeout(FOLDER_ANSWERS, there).await,
            Ok(Ok(true))
        ) {
            return Some(folder);
        }
    }
    None
}

/// Where the Save dialog opens: where the user saved last, and the first
/// time, or when that folder is gone, in their download folder.
#[cfg(desktop)]
async fn opens_in<R: Runtime>(webview: &tauri::Webview<R>) -> Option<PathBuf> {
    let last = webview
        .try_state::<LastFolder>()
        .and_then(|kept| kept.get());
    let downloads = download_folder(webview).ok();
    let home = webview.path().home_dir().ok();
    first_there([last, downloads, home].into_iter().flatten()).await
}

/// The user's download folder. Without one in their settings (no XDG
/// `user-dirs.dirs` on Linux), `Downloads` in the home folder, where the
/// webview would have put a download too.
fn download_folder<R: Runtime>(webview: &tauri::Webview<R>) -> Result<PathBuf, String> {
    let paths = webview.path();
    paths
        .download_dir()
        .or_else(|_| paths.home_dir().map(|home| home.join("Downloads")))
        .map_err(|e| format!("no download folder: {e}"))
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
    let dialog = match opens_in(webview).await {
        Some(folder) => dialog.set_directory(folder),
        None => dialog,
    }
    .set_parent(&webview.window());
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
    stopped: &watch::Receiver<bool>,
) -> Result<(), String> {
    let mark = content.came_from_the_internet();
    match picked {
        tauri_plugin_dialog::FilePath::Path(path) => {
            content
                .replace_at(
                    &path,
                    stopped,
                    Some(&app.state::<crate::HostState>().saves.journal),
                )
                .map_err(|e| failure("saving the file", e))?;
            if mark {
                mark_from_the_internet(&path);
            }
            #[cfg(desktop)]
            if let Some(last) = app.try_state::<LastFolder>() {
                last.keep(&path);
            }
            Ok(())
        }
        // A document provider replaces nothing atomically: the document the
        // user picked is written in place, and a failure along the way
        // leaves it incomplete, which the user is told.
        #[cfg(target_os = "android")]
        tauri_plugin_dialog::FilePath::Url(url) => {
            // Opening the document empties it: a cancel that came while the
            // dialog closed stops here, before anything is lost.
            if *stopped.borrow() {
                return Err(CANCELLED.to_owned());
            }
            let mut file = app
                .state::<crate::documents::Documents<R>>()
                .open_picked(url.as_str())
                .map_err(|e| format!("opening the file you picked: {e}"))?;
            content.copy_into(&mut file, stopped).map_err(|e| {
                let why = failure("", e);
                format!("the file you picked was left incomplete ({why})")
            })
        }
        #[cfg(not(target_os = "android"))]
        tauri_plugin_dialog::FilePath::Url(url) => {
            let path = url
                .to_file_path()
                .map_err(|_| format!("cannot write to {url}"))?;
            content
                .replace_at(
                    &path,
                    stopped,
                    Some(&app.state::<crate::HostState>().saves.journal),
                )
                .map_err(|e| failure("saving the file", e))?;
            if mark {
                mark_from_the_internet(&path);
            }
            Ok(())
        }
    }
}

/// Whether `stem` names a Windows device, which Windows opens instead of a
/// file whatever the extension: `CON`, `COM1`, `LPT²` and the like.
fn is_device(stem: &str) -> bool {
    let upper = stem.trim().to_uppercase();
    if matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    let chars: Vec<char> = upper.chars().collect();
    chars.len() == 4
        && (upper.starts_with("COM") || upper.starts_with("LPT"))
        && matches!(chars[3], '0'..='9' | '¹' | '²' | '³')
}

/// `s` cut to at most `bytes` bytes, never inside a character.
fn cut(s: &str, bytes: usize) -> &str {
    if s.len() <= bytes {
        return s;
    }
    let mut end = bytes;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// `name` as one file name: no directories, nothing a file system refuses,
/// at most [`NAME_BYTES`] bytes, never empty or a name that means a
/// directory or a device.
pub(crate) fn file_name(name: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let cleaned: String = last
        .chars()
        // Invisible, and they change the order the name is read in.
        .filter(|c| {
            !matches!(c, '\u{61c}' | '\u{200e}' | '\u{200f}'
                | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .map(|c| match c {
            ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let tidy = |s: &str| {
        // A leading dot would hide the file; Windows drops trailing dots and
        // spaces.
        s.trim()
            .trim_end_matches(['.', ' '])
            .trim_start_matches('.')
            .to_owned()
    };
    let mut cleaned = tidy(&cleaned);
    if cleaned.is_empty() {
        return "download".to_owned();
    }
    // The prefix that keeps a device's name from naming the device comes
    // first, so that the bound below leaves room for it.
    if is_device(cleaned.split('.').next().unwrap_or_default()) {
        cleaned = format!("_{cleaned}");
    }
    if cleaned.len() > NAME_BYTES {
        let (stem, ext) = split_extension(&cleaned);
        cleaned = if !ext.is_empty() && ext.len() <= EXTENSION_BYTES {
            format!("{}{ext}", tidy(cut(stem, NAME_BYTES - ext.len())))
        } else {
            tidy(cut(&cleaned, NAME_BYTES))
        };
    }
    if cleaned.is_empty() {
        "download".to_owned()
    } else {
        cleaned
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    thread_local! {
        /// Makes `sync_dir` fail on this test's thread.
        pub(super) static FAIL_SYNC: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }

    #[cfg(desktop)]
    #[test]
    fn the_folder_of_the_last_save_is_kept_for_the_next_run() {
        let dir = dir();
        let kept = || LastFolder(dir.join("data").join("save-folder.json"));
        assert_eq!(kept().get(), None, "nothing was saved yet");
        kept().keep(&dir.join("Pictures").join("one.png"));
        assert_eq!(kept().get(), Some(dir.join("Pictures")));
        kept().keep(&dir.join("Keys").join("keys.txt"));
        assert_eq!(kept().get(), Some(dir.join("Keys")));
        // Neither a damaged file nor a folder that depends on where the app
        // was started from is taken for one.
        for wrong in ["{", "\"Pictures\"", "\"\""] {
            std::fs::write(&kept().0, wrong).unwrap();
            assert_eq!(kept().get(), None, "{wrong}");
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(all(desktop, not(target_os = "macos")))]
    #[test]
    fn a_dialog_opens_in_the_first_folder_that_is_there() {
        let dir = dir();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("file"), b"").unwrap();
        let first = |folders: Vec<PathBuf>| tauri::async_runtime::block_on(first_there(folders));
        assert_eq!(
            first(vec![dir.join("gone"), dir.join("file"), dir.clone()]),
            Some(dir.clone())
        );
        assert_eq!(first(vec![dir.join("gone")]), None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_saved_file_is_saved_even_when_its_folder_cannot_be_synced() {
        let dir = dir();
        FAIL_SYNC.set(true);
        // Bytes, put under a new name.
        let saved = Content::Bytes(b"one".to_vec())
            .put_new(&dir, "one.bin", &go())
            .unwrap();
        assert_eq!(std::fs::read(&saved).unwrap(), b"one");
        // A download, linked under a new name.
        let saved = part_with(&dir, b"two")
            .put_new(&dir, "two.bin", &go())
            .unwrap();
        assert_eq!(std::fs::read(&saved).unwrap(), b"two");
        // Bytes, put in a picked place.
        let dest = dir.join("three.bin");
        Content::Bytes(b"three".to_vec())
            .replace_at(&dest, &go(), None)
            .unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"three");
        // A download, moved to a picked place.
        let dest = dir.join("four.bin");
        part_with(&dir, b"four")
            .replace_at(&dest, &go(), None)
            .unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"four");
        FAIL_SYNC.set(false);
        let _ = std::fs::remove_dir_all(dir);
    }

    fn dir() -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("dirac-save-{}", dirac_core::util::random_id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn what_comes_from_a_message_is_marked_as_from_the_internet() {
        // Windows reads this as the internet zone, as it read the webview's
        // downloads before.
        assert_eq!(FROM_THE_INTERNET, "[ZoneTransfer]\r\nZoneId=3\r\n");
        assert_eq!(
            zone_stream(Path::new("C:/Users/a/Downloads/photo.jpg")),
            std::ffi::OsString::from("C:/Users/a/Downloads/photo.jpg:Zone.Identifier")
        );
        assert!(Content::Bytes(b"a picture".to_vec()).came_from_the_internet());
        // A recovery key or exported keys are the app's own.
        assert!(!Content::Secret(b"key".to_vec()).came_from_the_internet());
        let dir = std::env::temp_dir().join(format!("dirac-mark-{}", new_handle()));
        std::fs::create_dir_all(&dir).unwrap();
        let (part, _) = Saves::new(dir.clone()).new_part().unwrap();
        assert!(Content::Downloaded(part).came_from_the_internet());
        let _ = std::fs::remove_dir_all(dir);
    }

    fn go() -> watch::Receiver<bool> {
        let (stop, stopped) = watch::channel(false);
        std::mem::forget(stop);
        stopped
    }

    fn part_with(dir: &Path, bytes: &[u8]) -> Content {
        let path = dir.join(format!("{}.part", new_handle()));
        let mut file = private_file(&path).unwrap();
        file.write_all(bytes).unwrap();
        Content::Downloaded(Part {
            path,
            file,
            extension: None,
            picked: None,
        })
    }

    fn owner(label: &str, connection: u64) -> Owner {
        Owner {
            label: label.to_owned(),
            connection,
        }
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
        assert_eq!(file_name("COM¹.log"), "_COM¹.log");
        assert_eq!(file_name("lpt³"), "_lpt³");
        assert_eq!(file_name("LPT0.txt"), "_LPT0.txt");
        assert_eq!(file_name("console.txt"), "console.txt");
        assert_eq!(file_name("COMPANY.txt"), "COMPANY.txt");
        assert_eq!(file_name("COM10.txt"), "COM10.txt");
    }

    #[test]
    fn a_name_reads_in_the_order_of_its_characters() {
        for mark in [
            '\u{61c}', '\u{200e}', '\u{200f}', '\u{202a}', '\u{202e}', '\u{2066}', '\u{2069}',
        ] {
            assert_eq!(
                file_name(&format!("notes{mark}2024.txt{mark}")),
                "notes2024.txt"
            );
            assert_eq!(file_name(&format!("C{mark}ON.txt")), "_CON.txt");
            assert_eq!(file_name(&mark.to_string()), "download");
        }
        // Names in other scripts, and emoji of several parts, stay.
        for name in ["מסמך.pdf", "مستند.pdf", "👩\u{200d}👧.png"] {
            assert_eq!(file_name(name), name);
        }
    }

    #[test]
    fn a_long_name_is_cut_whole_characters_at_a_time() {
        let long = format!("{}.pdf", "é".repeat(300));
        let name = file_name(&long);
        assert!(name.len() <= NAME_BYTES, "{}", name.len());
        assert!(name.ends_with(".pdf"));
        assert!(name.trim_end_matches(".pdf").chars().all(|c| c == 'é'));
        // Room for the download folder's " (9999)".
        assert!(format!("{} (9999)", name).len() <= 255);
        let no_extension = file_name(&"x".repeat(1000));
        assert_eq!(no_extension.len(), NAME_BYTES);
        let odd = file_name(&format!("{}.{}", "a".repeat(250), "b".repeat(100)));
        assert!(odd.len() <= NAME_BYTES);
        // Four bytes a character, cut on a boundary.
        let emoji = file_name(&"😀".repeat(100));
        assert!(emoji.len() <= NAME_BYTES && emoji.chars().all(|c| c == '😀'));
        // A device's name gets its prefix within the bound, extension kept.
        let device = file_name(&format!("CON.{}.jpg", "x".repeat(300)));
        assert!(device.len() <= NAME_BYTES, "{}", device.len());
        assert!(
            device.starts_with("_CON.") && device.ends_with(".jpg"),
            "{device}"
        );
        let device = file_name(&format!("CON.{}.jpg", "x".repeat(232)));
        assert_eq!(device.len(), NAME_BYTES);
        assert!(
            device.starts_with("_CON.") && device.ends_with(".jpg"),
            "{device}"
        );
    }

    #[test]
    fn the_download_folder_never_loses_a_file() {
        let dir = dir();
        std::fs::write(dir.join("photo.jpg"), b"older").unwrap();
        let second = Content::Bytes(b"newer".to_vec())
            .put_new(&dir, "photo.jpg", &go())
            .unwrap();
        assert_eq!(second, dir.join("photo (2).jpg"));
        let third = part_with(&dir, b"downloaded")
            .put_new(&dir, "photo.jpg", &go())
            .unwrap();
        assert_eq!(third, dir.join("photo (3).jpg"));
        assert_eq!(std::fs::read(dir.join("photo.jpg")).unwrap(), b"older");
        assert_eq!(std::fs::read(&second).unwrap(), b"newer");
        assert_eq!(std::fs::read(&third).unwrap(), b"downloaded");
        // The cache keeps nothing.
        let left: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().extension().is_some_and(|x| x == "part"))
            .collect();
        assert!(left.is_empty(), "{left:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_at_the_name_is_neither_followed_nor_replaced() {
        let dir = dir();
        let target = dir.join("elsewhere.txt");
        std::fs::write(&target, b"keep me").unwrap();
        std::os::unix::fs::symlink(&target, dir.join("notes.txt")).unwrap();
        for content in [Content::Bytes(b"new".to_vec()), part_with(&dir, b"new")] {
            let saved = content.put_new(&dir, "notes.txt", &go()).unwrap();
            assert_ne!(saved, dir.join("notes.txt"));
            assert_eq!(std::fs::read(&saved).unwrap(), b"new");
        }
        assert_eq!(std::fs::read(&target).unwrap(), b"keep me");
        assert!(dir.join("notes.txt").is_symlink());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_replaced_file_stays_until_the_new_one_is_complete() {
        let dir = dir();
        let dest = dir.join("out.bin");
        std::fs::write(&dest, b"the user's old file").unwrap();
        // Stopped: nothing changes.
        let (stop, stopped) = watch::channel(false);
        stop.send(true).unwrap();
        assert!(
            Content::Bytes(b"new".to_vec())
                .replace_at(&dest, &stopped, None)
                .is_err()
        );
        assert!(
            part_with(&dir, b"new")
                .replace_at(&dest, &stopped, None)
                .is_err()
        );
        assert_eq!(std::fs::read(&dest).unwrap(), b"the user's old file");
        // A destination that cannot be written: the old file stays.
        let gone = dir.join("no-such-folder").join("out.bin");
        assert!(
            Content::Bytes(b"new".to_vec())
                .replace_at(&gone, &go(), None)
                .is_err()
        );
        // Done: replaced, nothing left beside it.
        Content::Bytes(b"bytes".to_vec())
            .replace_at(&dest, &go(), None)
            .unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"bytes");
        part_with(&dir, b"downloaded")
            .replace_at(&dest, &go(), None)
            .unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"downloaded");
        let names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["out.bin".to_owned()]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_save_that_finishes_leaves_no_note_and_survives_the_next_start() {
        let dir = dir();
        let saves = Saves::new(dir.join("cache").join("downloads"));
        let picked = dir.join("picked");
        std::fs::create_dir_all(&picked).unwrap();
        let dest = picked.join("out.bin");
        Content::Bytes(b"done".to_vec())
            .replace_at(&dest, &go(), Some(&saves.journal))
            .unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"done");
        let names = |dir: &Path| std::fs::read_dir(dir).unwrap().count();
        assert_eq!(names(&picked), 1);
        let journal = dir.join("cache").join("unfinished-saves");
        let runs: Vec<_> = std::fs::read_dir(&journal)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.path().is_dir())
            .collect();
        assert_eq!(runs.len(), 1);
        assert_eq!(names(&runs[0].path()), 0);
        // The next start, while this one runs, and after it ended.
        Saves::new(dir.join("cache").join("downloads")).clean();
        drop(saves);
        Saves::new(dir.join("cache").join("downloads")).clean();
        assert_eq!(std::fs::read(&dest).unwrap(), b"done");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn waiting_files_are_the_user_s_alone() {
        use std::os::unix::fs::PermissionsExt;
        let dir = dir();
        let saves = Saves::new(dir.join("downloads"));
        let (part, _) = saves.new_part().unwrap();
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&dir.join("downloads")), 0o700);
        assert_eq!(mode(&part.path), 0o600);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Run under the umask in `DIRAC_TEST_UMASK` by
    /// [`saved_files_follow_the_user_s_umask`].
    #[cfg(unix)]
    #[test]
    #[ignore = "run by saved_files_follow_the_user_s_umask"]
    fn saved_files_under_a_umask() {
        use std::os::unix::fs::PermissionsExt;
        let Ok(umask) = std::env::var("DIRAC_TEST_UMASK") else {
            return;
        };
        let usual = 0o666 & !u32::from_str_radix(&umask, 8).unwrap();
        let dir = dir();
        let saves = Saves::new(dir.join("downloads"));
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        let downloaded = |bytes: &[u8]| {
            let (mut part, mut file) = saves.new_part().unwrap();
            file.write_all(bytes).unwrap();
            part.file = file;
            Content::Downloaded(part)
        };
        // New files: the user's usual access, but a secret is theirs alone.
        let saved = downloaded(b"a").put_new(&dir, "a.txt", &go()).unwrap();
        assert_eq!(mode(&saved), usual, "a download");
        let saved = Content::Bytes(b"b".to_vec())
            .put_new(&dir, "b.txt", &go())
            .unwrap();
        assert_eq!(mode(&saved), usual, "bytes");
        let saved = Content::Secret(b"c".to_vec())
            .put_new(&dir, "c.txt", &go())
            .unwrap();
        assert_eq!(mode(&saved), 0o600, "a secret");
        let picked = dir.join("picked.txt");
        downloaded(b"d").replace_at(&picked, &go(), None).unwrap();
        assert_eq!(mode(&picked), usual, "a new picked file");
        // A replaced file's access is kept, but never for a secret.
        for (content, expected) in [
            (downloaded(b"e"), 0o640),
            (Content::Bytes(b"e".to_vec()), 0o640),
            (Content::Secret(b"e".to_vec()), 0o600),
        ] {
            std::fs::write(&picked, b"old").unwrap();
            std::fs::set_permissions(&picked, std::fs::Permissions::from_mode(0o640)).unwrap();
            content.replace_at(&picked, &go(), None).unwrap();
            assert_eq!(mode(&picked), expected);
            assert_eq!(std::fs::read(&picked).unwrap(), b"e");
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn saved_files_follow_the_user_s_umask() {
        let test = std::env::current_exe().unwrap();
        for umask in ["077", "022", "027"] {
            let status = std::process::Command::new("sh")
                .arg("-c")
                .arg(format!(
                    "umask {umask} && exec \"$0\" --exact --ignored --quiet save::tests::saved_files_under_a_umask"
                ))
                .arg(&test)
                .env("DIRAC_TEST_UMASK", umask)
                .status()
                .unwrap();
            assert!(status.success(), "under umask {umask}");
        }
    }

    #[test]
    fn a_handle_is_its_connection_s_alone_and_serves_once() {
        let dir = dir();
        let saves = Saves::new(dir.join("downloads"));
        let (part, _) = saves.new_part().unwrap();
        let path = part.path.clone();
        let (stop, _) = watch::channel(false);
        let handle = new_handle();
        assert!(handle.len() >= 32);
        saves.ops.lock().unwrap().insert(
            handle.clone(),
            Op {
                owner: owner("main", 2),
                stop,
                step: Step::Ready(part),
            },
        );
        let ready = |s: &Step| matches!(s, Step::Ready(_));
        // Another window, or the same window's earlier page, gets nothing.
        assert!(
            saves
                .advance(&owner("other", 2), &handle, ready, Step::Saving)
                .is_err()
        );
        assert!(
            saves
                .advance(&owner("main", 1), &handle, ready, Step::Saving)
                .is_err()
        );
        saves.cancel(&owner("main", 1), &handle);
        assert!(path.exists());
        let (left, stopped) = saves
            .advance(&owner("main", 2), &handle, ready, Step::Saving)
            .unwrap();
        // Taken once.
        assert!(
            saves
                .advance(&owner("main", 2), &handle, ready, Step::Saving)
                .is_err()
        );
        // A cancel reaches the save that has the file.
        assert!(!*stopped.borrow());
        saves.cancel(&owner("main", 2), &handle);
        assert!(*stopped.borrow());
        let Step::Ready(part) = left else { panic!() };
        drop(part);
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_window_s_end_removes_its_files() {
        let dir = dir();
        let saves = Saves::new(dir.join("downloads"));
        let (part, _) = saves.new_part().unwrap();
        let path = part.path.clone();
        let (stop, stopped) = watch::channel(false);
        saves.ops.lock().unwrap().insert(
            "h".to_owned(),
            Op {
                owner: owner("main", 1),
                stop,
                step: Step::Ready(part),
            },
        );
        saves.drop_window("main");
        assert!(!path.exists());
        assert!(*stopped.borrow());
        assert!(saves.ops.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn only_the_app_s_media_addresses_are_downloaded() {
        assert!(url_of("dirac-media://localhost/%40a%3Ab/download/b/c").is_ok());
        assert!(url_of("http://dirac-media.localhost/%40a%3Ab/download/b/c").is_ok());
        assert!(url_of("https://example.org/_matrix/media/v3/download/b/c").is_err());
        assert!(url_of("file:///etc/passwd").is_err());
    }

    #[test]
    fn a_linked_file_is_saved_only_as_the_picture_its_bytes_show() {
        let png = [
            0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d,
        ];
        assert_eq!(picture_kind(&png), Some(("image/png", "png")));
        let jpeg = [0xff, 0xd8, 0xff, 0xe0, 0, 0x10, b'J', b'F', b'I', b'F'];
        assert_eq!(picture_kind(&jpeg).map(|(_, e)| e), Some("jpg"));
        // Not pictures: text, a program, a sound.
        assert_eq!(picture_kind(b"image"), None);
        assert_eq!(picture_kind(b"MZ\x90\x00\x03\x00\x00\x00\x04\x00"), None);
        assert_eq!(
            picture_kind(b"<html><script>alert(1)</script></html>"),
            None
        );
        assert_eq!(picture_kind(b"ID3\x03\x00\x00\x00\x00\x00\x00"), None);
        // The extension follows the bytes, not the name the address gave.
        assert_eq!(with_extension("cat.exe", "png"), "cat.png");
        assert_eq!(with_extension("cat.png", "jpg"), "cat.jpg");
        assert_eq!(with_extension("cat", "webp"), "cat.webp");
        assert_eq!(with_extension(".exe", "png"), ".exe.png");
        assert_eq!(with_extension("", "png"), "image.png");
    }

    #[test]
    fn a_linked_file_is_told_apart_from_the_app_s_media() {
        assert_eq!(
            linked("https://example.org/picture.png").as_deref(),
            Some("https://example.org/picture.png")
        );
        assert_eq!(
            linked("http://localhost:8080/a.png").as_deref(),
            Some("http://localhost:8080/a.png")
        );
        assert_eq!(
            linked("http://dirac-media.localhost/%40a%3Ab/download/b/c"),
            None
        );
        assert_eq!(
            linked("dirac-media://localhost/%40a%3Ab/download/b/c"),
            None
        );
        assert_eq!(linked("file:///etc/passwd"), None);
        assert_eq!(linked("blob:http://tauri.localhost/1234"), None);
    }

    /// A linked picture is fetched only once the user picked where it goes:
    /// the dialog comes first, and only the user can answer it.
    #[test]
    fn only_the_users_save_fetches_a_linked_picture() {
        assert!(picked_first(&Source::Linked(
            "http://example.org/logo.png".to_owned()
        )));
        assert!(picked_first(&Source::Linked(
            " HTTP://example.org/logo.png".to_owned()
        )));
        // https too: every linked picture is fetched as the user's Save.
        assert!(picked_first(&Source::Linked(
            "https://192.168.77.20/logo.png".to_owned()
        )));
        assert_eq!(
            linked_name("http://example.org/a/logo%20big.png?x=1"),
            "logo big.png"
        );
        assert_eq!(linked_name("http://example.org/"), "image");
    }
}
