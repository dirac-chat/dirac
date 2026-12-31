//! The Dirac backend in the desktop and mobile apps: a Tauri plugin that
//! runs [`dirac_core::Backend`] in the app's own process.
//!
//! The UI attaches with `connect` and takes numbered replies under the
//! media scheme (`/link/take`). A reload closes the previous attachment.
//! The connection number and key identify the recipient of the replies.
//!
//! - `send` takes the window's protocol messages, in order. Messages a page
//!   sent before it reloaded are refused rather than handed to the page that
//!   replaced it.
//! - `stage` hands the backend a file for a command to name. Its bytes come
//!   as the raw body of one call or of several in a row, so that a large file
//!   never has to be read into the page whole. `discard` drops a file the
//!   page gave up on, finished or not, which no command took.
//! - `stage_share` takes a file shared to the app on Android, which the
//!   share target copied into the app's cache and named by an ID: it hands
//!   the copy itself to the backend, which deletes it once read. The page
//!   never holds the file: it shows it from the media scheme, which serves
//!   the copy a range at a time (`<base>/share/<ID>`). `amend_share` writes
//!   over a few bytes of the copy before, where a film says where it was
//!   taken.
//!
//! Media loads by URL from the `dirac-media` scheme ([`media`]), which the
//! backend answers from the account's media cache or its homeserver.
//!
//! Files are saved to disk by `begin_download`, `download`, `save` and
//! `cancel_save` ([`save`]): the page names what to save, never where. A
//! file the backend makes for the user (a key export) goes into a file the
//! page reserved with `reserve_file`, which `save` then writes: the page
//! never holds it.

#![recursion_limit = "256"]

#[cfg(target_os = "android")]
pub mod android;
#[cfg(desktop)]
pub mod browser;
#[cfg(any(target_os = "ios", test))]
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
mod call_screen;
#[cfg(desktop)]
mod conditions;
#[cfg(target_os = "android")]
mod documents;
#[cfg(target_os = "ios")]
pub mod ios;
#[cfg(target_os = "ios")]
pub mod ios_call_sound;
#[cfg(target_os = "ios")]
pub mod ios_callkit;
#[cfg(target_os = "ios")]
pub mod ios_keyboard;
#[cfg(desktop)]
mod keeper;
mod link;
mod media;
pub mod notifier;
#[cfg(all(target_os = "android", feature = "own-calls"))]
mod own_call;
#[cfg(all(target_os = "ios", feature = "own-calls"))]
pub mod own_call_ios;
mod process;
mod save;
mod store_key;
#[cfg(target_os = "android")]
mod tls;
#[cfg(desktop)]
pub mod trust;
mod unfinished;
mod webview_storage;

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

use dirac_core::{Backend, Connection, host::native::DirHost, protocol::Down};
use dirac_protocol::{Up, media::FileRef};
use tauri::{
    AppHandle, Emitter, Manager, RunEvent, Runtime, State, WindowEvent,
    ipc::{Channel, InvokeBody, Request},
    plugin::{Builder, TauriPlugin},
};

/// The plugin's name: commands are `plugin:dirac-host-tauri|<command>`.
pub const NAME: &str = "dirac-host-tauri";

/// The URI scheme media loads from.
pub const MEDIA_SCHEME: &str = "dirac-media";

pub use dirac_core::came_back;
pub use dirac_core::log_redact::Redacting;
pub use dirac_core::protocol;
pub use store_key::Encryption;

/// A connection to the backend that belongs to the app itself rather than
/// to a window, such as the desktop app's own system notifications. It
/// speaks the protocol a window speaks; dropping it closes its streams.
pub struct NativeConnection {
    backend: Backend,
    connection: Arc<Connection>,
}

impl NativeConnection {
    /// Sends one message to the backend.
    pub fn send(&self, up: Up) {
        self.backend.handle(&self.connection, up);
    }
}

impl Drop for NativeConnection {
    fn drop(&mut self) {
        self.connection.close();
    }
}

/// Connects to the backend, starting it if it has not started; what the
/// backend sends goes to `sink`.
pub async fn connect_native<R: Runtime>(
    app: &tauri::AppHandle<R>,
    sink: impl Fn(Down) + Send + Sync + 'static,
) -> Result<NativeConnection, String> {
    let state = app
        .try_state::<HostState>()
        .ok_or_else(|| "the backend is not part of this app".to_owned())?;
    connect_to(&state.process, sink).await
}

/// Connects to this process's backend whether or not a Tauri app runs in
/// it, as code that also runs without a window does (on Android, for a
/// push); what the backend sends goes to `sink`.
pub async fn connect_process(
    sink: impl Fn(Down) + Send + Sync + 'static,
) -> Result<NativeConnection, String> {
    let process = process::current().ok_or_else(|| "the backend has not been set up".to_owned())?;
    connect_to(&process, sink).await
}

async fn connect_to(
    process: &process::Process,
    sink: impl Fn(Down) + Send + Sync + 'static,
) -> Result<NativeConnection, String> {
    let backend = process.backend().await?;
    let connection = backend.connect(Arc::new(sink));
    Ok(NativeConnection {
        backend,
        connection,
    })
}

/// The headers of a `page_journal_put_part` call: the file's key, and the
/// part's number.
const JOURNAL_FILE: &str = "dirac-journal-file";
const JOURNAL_PART: &str = "dirac-journal-part";
/// The header naming the file a `stage` call adds to.
const STAGE_ID: &str = "dirac-stage-id";
/// The header that says more of the file follows.
const STAGE_MORE: &str = "dirac-stage-more";
/// The header of a file's first part that gives the size of the whole file,
/// so that it is kept in one allocation of that size.
const STAGE_SIZE: &str = "dirac-stage-size";

/// How the app sets the backend up.
#[derive(Clone, Debug, Default)]
pub struct Options {
    /// Where the backend keeps the account registry and every account's
    /// stores. The app's data directory when absent.
    pub data_dir: Option<PathBuf>,
    /// The name a new device gets when the login does not give one.
    pub device_name: Option<String>,
    /// The proxy every request to a homeserver goes through.
    pub proxy: Option<String>,
    /// Never has the system trust a certificate for the app in browser tabs,
    /// which then stays on HTTP: for an installation nothing of the app's
    /// runs at the end of, to take the certificate away again.
    pub no_tabs_certificate: bool,
    /// A folder to run the thumbnail worker from a copy in, where the app's
    /// own folder lets nobody open it to the worker's container (Windows'
    /// folder of packaged apps).
    pub thumbnail_worker_copy: Option<std::path::PathBuf>,
}

/// A window's connection, with the number `connect` gave it.
struct Attached {
    number: u64,
    connection: Arc<Connection>,
    /// The way of its messages ([`link`]).
    link: Arc<link::Link>,
    /// What the page names to take its messages: only the page that
    /// connected knows it.
    key: String,
}

/// A file a window is still sending in parts.
struct Partial {
    /// The webview it comes from; a reload drops what it had not finished.
    label: String,
    data: Vec<u8>,
}

struct HostState {
    /// The process's backend, which this app uses and does not own.
    process: Arc<process::Process>,
    /// Its host, which holds the files windows stage.
    host: Arc<DirHost>,
    /// The connection of each window, by the label of its webview.
    connections: Mutex<HashMap<String, Attached>>,
    next_connection: AtomicU64,
    /// The account whose Developer Tools page each window connection shows
    /// with the switch on, by the label of its webview: the one account and
    /// connection whose access token the window may copy.
    developer_tools: Mutex<HashMap<String, (u64, String)>>,
    /// The same for the browser tabs, by each browser's session with the app.
    #[cfg(desktop)]
    tab_developer_tools: Mutex<HashMap<String, String>>,
    /// Files that are still arriving, by the ID they will have.
    partial: Mutex<HashMap<String, Partial>>,
    /// The window connection that staged each file the host holds, which
    /// alone may save it.
    staged: Mutex<HashMap<String, save::Owner>>,
    media: media::Cache,
    saves: Arc<save::Saves>,
    /// Where the share target leaves its copies of shared files, if the app
    /// takes shares.
    shares: Option<PathBuf>,
}

impl HostState {
    /// The backend, started on first use. A start that failed is tried
    /// again by the next caller.
    pub(crate) async fn backend(&self) -> Result<Backend, String> {
        self.process.backend().await
    }

    /// The window's connection, if it is still the one numbered `number`.
    fn connection(
        &self,
        label: &str,
        number: u64,
    ) -> Result<(Arc<Connection>, Arc<link::Link>), String> {
        match self.connections.lock().unwrap().get(label) {
            Some(attached) if attached.number == number => {
                Ok((attached.connection.clone(), attached.link.clone()))
            }
            Some(attached) => {
                tracing::debug!(
                    label,
                    connection = number,
                    current = attached.number,
                    "a call names a window connection that was replaced"
                );
                Err("the page that sent this has been replaced".to_owned())
            }
            None => Err("this window has not connected".to_owned()),
        }
    }

    #[cfg(test)]
    fn attach(&self, label: &str, connection: Arc<Connection>, link: Arc<link::Link>) -> Linked {
        let number = self.next_connection.fetch_add(1, Ordering::Relaxed);
        self.attach_at(label, connection, link, number).unwrap()
    }

    /// Take a ticket before waiting for startup. A late start must never
    /// replace a newer connection, even if its page gave up on the answer.
    fn attach_at(
        &self,
        label: &str,
        connection: Arc<Connection>,
        link: Arc<link::Link>,
        number: u64,
    ) -> Result<Linked, String> {
        let key = matrix_sdk::ruma::TransactionId::new().to_string();
        let mut connections = self.connections.lock().unwrap();
        if let Some(current) = connections
            .get(label)
            .filter(|current| current.number >= number)
        {
            tracing::debug!(
                label,
                connection = number,
                current = current.number,
                "a window's connection came after a newer one and is refused"
            );
            return Err("the page that sent this has been replaced".to_owned());
        }
        let old = connections.insert(
            label.to_owned(),
            Attached {
                number,
                connection,
                link,
                key: key.clone(),
            },
        );
        drop(connections);
        self.developer_tools.lock().unwrap().remove(label);
        self.drop_partial(label);
        self.drop_staged(label);
        self.saves.drop_window(label);
        tracing::debug!(
            label,
            connection = number,
            replaced = old.as_ref().map(|old| old.number),
            "a window connected"
        );
        // The window reloaded: what the old page had open goes.
        if let Some(old) = old {
            old.connection.close();
            old.link.close();
        }
        Ok(Linked {
            connection: number,
            key,
        })
    }

    /// The way of the window's connection numbered `number`, if `key` is
    /// its key.
    fn link(&self, label: &str, number: u64, key: &str) -> Option<Arc<link::Link>> {
        match self.connections.lock().unwrap().get(label) {
            Some(attached) if attached.number == number && attached.key == key => {
                Some(attached.link.clone())
            }
            _ => None,
        }
    }

    fn disconnect(&self, label: &str) {
        let old = self.connections.lock().unwrap().remove(label);
        if let Some(old) = &old {
            tracing::debug!(
                label,
                connection = old.number,
                "a window's connection ended"
            );
        }
        self.developer_tools.lock().unwrap().remove(label);
        self.drop_partial(label);
        self.drop_staged(label);
        self.saves.drop_window(label);
        if let Some(old) = old {
            old.connection.close();
            old.link.close();
        }
    }

    /// Records which account's Developer Tools page the window's current
    /// connection shows with the switch on, or that it shows none: only the
    /// settings page tells, as it opens, as the switch turns, and as it
    /// closes. A reload or a new connection forgets it.
    fn show_developer_tools(&self, label: &str, account: Option<String>) -> Result<(), String> {
        let number = self.owner(label)?.connection;
        let mut shown = self.developer_tools.lock().unwrap();
        match account {
            Some(account) => shown.insert(label.to_owned(), (number, account)),
            None => shown.remove(label),
        };
        Ok(())
    }

    /// Whether the window may have this account's access token copied: only
    /// while its current connection shows that account's Developer Tools
    /// page with the switch on.
    fn may_copy_access_token(&self, label: &str, account: &str) -> Result<(), String> {
        let number = self.owner(label)?.connection;
        match self.developer_tools.lock().unwrap().get(label) {
            Some((shown, shown_account)) if *shown == number && shown_account == account => Ok(()),
            _ => Err("Developer Tools is not open for this account".to_owned()),
        }
    }

    /// As [`Self::show_developer_tools`], for a browser tab, by its browser's
    /// session with the app.
    #[cfg(desktop)]
    pub(crate) fn show_developer_tools_in_tab(&self, session: &str, account: Option<String>) {
        let mut shown = self.tab_developer_tools.lock().unwrap();
        match account {
            Some(account) => shown.insert(session.to_owned(), account),
            None => shown.remove(session),
        };
    }

    /// As [`Self::may_copy_access_token`], for a browser tab.
    #[cfg(desktop)]
    pub(crate) fn may_copy_access_token_in_tab(
        &self,
        session: &str,
        account: &str,
    ) -> Result<(), String> {
        match self.tab_developer_tools.lock().unwrap().get(session) {
            Some(shown) if shown == account => Ok(()),
            _ => Err("Developer Tools is not open for this account".to_owned()),
        }
    }

    /// The window's connection, as the owner of what it starts.
    fn owner(&self, label: &str) -> Result<save::Owner, String> {
        match self.connections.lock().unwrap().get(label) {
            Some(attached) => Ok(save::Owner {
                label: label.to_owned(),
                connection: attached.number,
            }),
            None => Err("this window has not connected".to_owned()),
        }
    }

    /// Forgets the files a window staged and no command took.
    fn drop_staged(&self, label: &str) {
        let ids: Vec<String> = {
            let mut staged = self.staged.lock().unwrap();
            let ids = staged
                .iter()
                .filter(|(_, owner)| owner.label == label)
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>();
            ids.iter().for_each(|id| {
                staged.remove(id);
            });
            ids
        };
        for id in ids {
            self.host.discard_file(&id);
        }
    }

    /// Drops the file `id` that the window is still sending or staged and
    /// no command took: the page gave up on it (the user withdrew the
    /// message, a later part or the command failed). Only the window's
    /// current connection reaches its own files; any other ID, or one a
    /// command took, is left as it is.
    fn discard(&self, label: &str, id: &str) {
        {
            let mut partials = self.partial.lock().unwrap();
            if partials
                .get(id)
                .is_some_and(|partial| partial.label == label)
            {
                partials.remove(id);
            }
        }
        let Ok(owner) = self.owner(label) else {
            return;
        };
        let mine = {
            let mut staged = self.staged.lock().unwrap();
            match staged.get(id) {
                Some(by) if *by == owner => staged.remove(id).is_some(),
                _ => false,
            }
        };
        if mine {
            tracing::debug!(%id, "dropped a staged file the page gave up on");
            self.host.discard_file(id);
        }
    }

    /// Takes the file `id` that the window connection `owner` staged.
    async fn take_staged(&self, owner: &save::Owner, id: &str) -> Result<Vec<u8>, String> {
        {
            let mut staged = self.staged.lock().unwrap();
            match staged.get(id) {
                Some(by) if by == owner => staged.remove(id),
                _ => return Err(format!("no file {id} was staged")),
            };
        }
        dirac_core::host::Host::take_file(self.host.as_ref(), id)
            .await
            .ok_or_else(|| format!("no file {id} was staged"))
    }

    /// Reserves a file for the backend to fill, which only the window
    /// connection `owner` may save, and which goes with that connection.
    fn reserve_file(&self, owner: save::Owner) -> FileRef {
        let id = self.file_id();
        self.staged.lock().unwrap().insert(id.clone(), owner);
        self.host.reserve_file(id.clone());
        FileRef { id }
    }

    /// Forgets the files a window had not finished sending.
    fn drop_partial(&self, label: &str) {
        self.partial
            .lock()
            .unwrap()
            .retain(|_, partial| partial.label != label);
    }

    /// Takes in one part of a file: the first when `id` is absent, the last
    /// unless `more`. A finished file goes to the host. The first part of a
    /// file that comes in several may give the `size` of the whole, which is
    /// then set aside at once: the file grows into it without being copied
    /// as it grows, and is held with no room to spare. A size that cannot be
    /// set aside fails the file before any of it is held.
    fn stage_part(
        &self,
        label: &str,
        id: Option<&str>,
        more: bool,
        size: Option<u64>,
        part: &[u8],
    ) -> Result<FileRef, String> {
        let (id, mut data) = match id {
            None => {
                let mut data = Vec::new();
                let whole = match size {
                    Some(size) if more => usize::try_from(size)
                        .map_err(|_| "the file is too large to stage".to_owned())?,
                    _ => part.len(),
                };
                data.try_reserve_exact(whole.max(part.len()))
                    .map_err(|_| "the file is too large to stage".to_owned())?;
                data.extend_from_slice(part);
                (self.file_id(), data)
            }
            Some(id) => {
                let partial = {
                    let mut partials = self.partial.lock().unwrap();
                    match partials.get(id) {
                        Some(partial) if partial.label == label => partials.remove(id),
                        _ => None,
                    }
                }
                .ok_or_else(|| format!("no file {id} is being sent"))?;
                let mut data = partial.data;
                data.extend_from_slice(part);
                (id.to_owned(), data)
            }
        };
        if more {
            self.partial.lock().unwrap().insert(
                id.clone(),
                Partial {
                    label: label.to_owned(),
                    data,
                },
            );
        } else {
            // Only a size the page gave wrong, or none, leaves room to spare.
            if data.capacity() > data.len() {
                data.shrink_to_fit();
            }
            tracing::debug!(%id, size = data.len(), "staged a file");
            if let Ok(owner) = self.owner(label) {
                self.staged.lock().unwrap().insert(id.clone(), owner);
            }
            self.host.put_file(id.clone(), data);
        }
        Ok(FileRef { id })
    }

    /// The copy of the shared file `share`. An ID is all the page can
    /// name, so it reaches no other file.
    fn share_path(&self, share: &str) -> Result<PathBuf, String> {
        let valid = !share.is_empty()
            && share.len() <= 64
            && share.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
        if !valid {
            return Err("that does not name a shared file".to_owned());
        }
        let dir = self
            .shares
            .as_ref()
            .ok_or_else(|| "this app takes no shared files".to_owned())?;
        let path = dir.join(share);
        if !path.is_file() {
            return Err(format!("the shared file {share} is gone"));
        }
        Ok(path)
    }

    /// Names the copies of shared files that still wait to be sent for the
    /// next start of the app, which deletes all others (`ShareTargetPlugin.kt`).
    fn keep_shares(&self, shares: &[String]) -> std::io::Result<()> {
        let Some(list) = self.shares.as_ref().and_then(|dir| dir.parent()) else {
            return Ok(());
        };
        let kept: Vec<_> = shares
            .iter()
            .filter(|share| self.share_path(share).is_ok())
            .map(String::as_str)
            .collect();
        std::fs::write(list.join("shares-kept"), kept.join("\n"))
    }

    /// Hands the backend the copy of a shared file, which it deletes once
    /// it has read it.
    fn stage_share(&self, share: &str) -> Result<FileRef, String> {
        let path = self.share_path(share)?;
        let id = self.file_id();
        tracing::debug!(%id, %share, "staged a shared file");
        self.host.put_copy(id.clone(), path);
        Ok(FileRef { id })
    }

    /// Writes `changes` over the copy of a shared file, which keeps its
    /// length. A copy the backend took already is gone by its ID.
    fn amend_share(&self, share: &str, changes: &[ShareChange]) -> Result<(), String> {
        use base64::{Engine, engine::general_purpose::STANDARD};
        use std::io::{Read, Seek, SeekFrom, Write};
        let path = self.share_path(share)?;
        let failed = |error: std::io::Error| format!("the shared file cannot be written: {error}");
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .open(path)
            .map_err(failed)?;
        let size = file.metadata().map_err(failed)?.len();
        for change in changes {
            let bytes = change
                .bytes
                .as_deref()
                .map(|text| STANDARD.decode(text))
                .transpose()
                .map_err(|error| format!("a change is not base64: {error}"))?;
            let fits = change
                .start
                .checked_add(change.length)
                .is_some_and(|end| end <= size)
                && bytes
                    .as_ref()
                    .is_none_or(|bytes| bytes.len() as u64 == change.length);
            if !fits {
                return Err("a change does not fit the shared file".to_owned());
            }
            file.seek(SeekFrom::Start(change.start)).map_err(failed)?;
            match bytes {
                Some(bytes) => file.write_all(&bytes),
                None => {
                    std::io::copy(&mut std::io::repeat(0).take(change.length), &mut file).map(drop)
                }
            }
            .map_err(failed)?;
        }
        Ok(())
    }

    fn new(process: Arc<process::Process>, downloads: PathBuf, shares: Option<PathBuf>) -> Self {
        let media = process.media.clone();
        Self {
            host: process.host.clone(),
            process,
            connections: Mutex::new(HashMap::new()),
            next_connection: AtomicU64::new(1),
            developer_tools: Mutex::new(HashMap::new()),
            #[cfg(desktop)]
            tab_developer_tools: Mutex::new(HashMap::new()),
            partial: Mutex::new(HashMap::new()),
            staged: Mutex::new(HashMap::new()),
            media,
            saves: save::Saves::new(downloads),
            shares,
        }
    }

    /// An ID for a staged file that no other page can guess.
    fn file_id(&self) -> String {
        format!(
            "native-{}{}",
            dirac_core::util::random_id(),
            dirac_core::util::random_id()
        )
    }
}

/// What `connect` answers: the number `send` names the connection by, and
/// the key the page takes its messages with.
#[derive(serde::Serialize)]
struct Linked {
    connection: u64,
    key: String,
}

/// Attaches the calling window. The page takes the backend's messages under
/// the media scheme, at `/link/take` ([`link`]).
#[tauri::command]
async fn connect<R: Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, HostState>,
) -> Result<Linked, String> {
    let number = state.next_connection.fetch_add(1, Ordering::Relaxed);
    tracing::debug!(
        label = webview.label(),
        connection = number,
        "a window connects"
    );
    let backend = state.backend().await?;
    let link = Arc::new(link::Link::new());
    let conn = backend.connect(Arc::new({
        let link = link.clone();
        move |down: Down| match serde_json::to_string(&down) {
            Ok(json) => link.push(json),
            Err(error) => tracing::error!(%error, "a message for the page could not be written"),
        }
    }));
    state.attach_at(webview.label(), conn, link, number)
}

/// Takes in protocol messages from the calling window, in order, if they
/// come from the page that holds `connection`. `batch` numbers them: a
/// batch that arrived before is not handled again ([`link`]).
#[tauri::command]
async fn send<R: Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, HostState>,
    connection: u64,
    batch: u64,
    messages: Vec<Up>,
) -> Result<(), String> {
    let backend = state.backend().await?;
    let (conn, link) = state.connection(webview.label(), connection)?;
    link.arrived_up(batch, || {
        // Commit the batch here, under its delivery lock. A close after
        // this check can still abort a subscription as it registers.
        if conn.is_closed() {
            return;
        }
        for up in messages {
            backend.handle(&conn, up);
        }
    });
    Ok(())
}

/// Answers at once and sends `number` back over the numbered link as an
/// event (`link.echo`): the page learns whether answers to its calls and the
/// channel each still reach it, without the backend's own work in the way.
#[tauri::command]
fn probe<R: Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, HostState>,
    connection: u64,
    number: u64,
) -> Result<(), String> {
    state
        .connection(webview.label(), connection)?
        .0
        .send(Down::Event {
            account: None,
            kind: "link.echo".to_owned(),
            data: number.into(),
        });
    Ok(())
}

/// Where what the page keeps across a restart waits for the next start,
/// found once as the app starts ([`carry_file`]).
struct RestartCarry(Option<PathBuf>);

/// Where what the page keeps across a restart waits for the next start.
/// Never asked of `app.path()` while a command runs: on Android that asks
/// the activity's looper and waits for it, and a page that loads meanwhile
/// holds the looper waiting for the command (see `take_carry`).
fn carry_file<R: Runtime>(app: &tauri::AppHandle<R>) -> Option<PathBuf> {
    app.try_state::<RestartCarry>()
        .and_then(|carry| carry.0.clone())
}

/// Restarts the app for a window whose way to the backend stopped
/// answering, keeping `carry` (the page's drafts and open views) and the
/// copies of the files `shares` names for the next start. Asked of the app
/// only: on Android the call reaches it while nothing reaches the page any
/// more, and the restart goes to Android directly, not through the looper the
/// page's answers stopped on. Not on the runtime either (`async`), whose
/// threads the backend may be holding.
#[tauri::command]
fn restart<R: Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, HostState>,
    carry: Option<String>,
    shares: Option<Vec<String>>,
) -> Result<(), String> {
    if let Err(error) = state.keep_shares(&shares.unwrap_or_default()) {
        tracing::warn!(%error, "the shared files could not be kept across the restart");
    }
    if let (Some(carry), Some(file)) = (carry, carry_file(&app)) {
        if let Some(dir) = file.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Err(error) = std::fs::write(&file, carry) {
            tracing::warn!(%error, "the page's drafts could not be kept across the restart");
        }
    }
    tracing::warn!("the window stopped hearing from the backend; the app restarts");
    #[cfg(target_os = "android")]
    {
        notifier::android::restart_app()
    }
    // An app cannot start itself again on iOS: a new page makes a new way to
    // the backend, and takes what this one kept.
    #[cfg(target_os = "ios")]
    {
        app.get_webview_window(media::MAIN_WEBVIEW)
            .ok_or("there is no window")?
            .reload()
            .map_err(|error| error.to_string())
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        app.request_restart();
        Ok(())
    }
}

/// What the page kept across a restart (`restart`), once. Every page asks
/// as it starts. A command that is not `async` runs under Tauri's lock of
/// its plugins, which Android's looper takes for each page that starts or
/// finishes loading: one that waited on the looper there (as `app.path()`
/// does on Android) held the app still for good, with a blank page.
#[tauri::command]
async fn take_carry<R: Runtime>(app: tauri::AppHandle<R>) -> Option<String> {
    let file = carry_file(&app)?;
    let carry = std::fs::read_to_string(&file).ok();
    let _ = std::fs::remove_file(&file);
    carry
}

/// Whether the app is off screen, as the activity's resume and pause say
/// (Android; elsewhere a window's page says it itself).
fn off_screen() -> bool {
    #[cfg(target_os = "android")]
    {
        !process::on_screen()
    }
    #[cfg(not(target_os = "android"))]
    {
        false
    }
}

fn take_method_allowed(method: &tauri::http::Method) -> bool {
    *method == tauri::http::Method::GET
}

fn take_link<R: Runtime>(
    app: &tauri::AppHandle<R>,
    label: &str,
    request: &tauri::http::Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    let query = request.uri().query();
    // Only the app's own page may read its messages: a request from any
    // other origin (a frame, another page) is refused here, whatever key
    // it names, and its answer would not be readable there either.
    let origins = app.try_state::<media::AppOrigins>();
    let origins = origins.as_ref().map_or(&[][..], |origins| &origins.0[..]);
    let origin = request
        .headers()
        .get(tauri::http::header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .filter(|origin| origins.iter().any(|own| own == origin))
        .map(ToOwned::to_owned);
    let own_page = origin.is_some();
    let answer = move |status: u16, body: String| {
        let mut response = tauri::http::Response::builder()
            .status(status)
            .header(tauri::http::header::CONTENT_TYPE, "application/json")
            .header(tauri::http::header::CACHE_CONTROL, "no-store")
            .header(tauri::http::header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .body(body.into_bytes())
            .unwrap();
        if let Some(origin) = &origin {
            response = media::for_origin(response, origin);
        }
        response
    };
    if !own_page {
        responder.respond(answer(
            403,
            "\"only the app's own page takes its messages\"".into(),
        ));
        return;
    }
    if !take_method_allowed(request.method()) {
        let mut response = answer(405, "\"only GET takes messages\"".into());
        response.headers_mut().insert(
            tauri::http::header::ALLOW,
            tauri::http::HeaderValue::from_static("GET"),
        );
        responder.respond(response);
        return;
    }
    let (Some(number), Some(key), Some(after)) = (
        link::query_number(query, "connection"),
        link::query_text(query, "key"),
        // A CORS-safelisted header keeps the cursor out of Android's
        // per-URL interception table without a preflight per request.
        request
            .headers()
            .get(tauri::http::header::ACCEPT)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("application/json; after="))
            .and_then(|value| value.parse::<u64>().ok()),
    ) else {
        responder.respond(answer(
            400,
            "\"a request for messages names its connection\"".into(),
        ));
        return;
    };
    let Some(link) = app.state::<HostState>().link(label, number, key) else {
        // Another page connected since, or none did with that key.
        tracing::debug!(
            label,
            connection = number,
            "a request for messages names a connection that is gone"
        );
        responder.respond(answer(409, "\"the connection is gone\"".into()));
        return;
    };
    // Calls and pending commands need replies even while off screen.
    let prompt = link::query_number(query, "prompt") == Some(1);
    let wait = link::wait_for(prompt);
    let held = move || !prompt && off_screen();
    tauri::async_runtime::spawn(async move {
        let response = match link.take(after, wait, held, link::screen()).await {
            link::Taken::Messages(mut json) => {
                if off_screen() {
                    json.pop();
                    json.push_str(r#","away":true}"#);
                }
                answer(200, json)
            }
            link::Taken::Lost => answer(410, "\"messages were lost\"".into()),
            link::Taken::Closed => {
                tracing::debug!(
                    connection = number,
                    "a request for messages ends with its connection"
                );
                answer(409, "\"the connection is gone\"".into())
            }
        };
        responder.respond(response);
    });
}

/// The bytes a `stage` call carries: its raw body, or, where the webview
/// sends calls as JSON (Android), `{"base64": "..."}`.
fn part_of(body: &InvokeBody) -> Result<std::borrow::Cow<'_, [u8]>, String> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    match body {
        InvokeBody::Raw(data) => Ok(data.as_slice().into()),
        InvokeBody::Json(value) => match value.get("base64").and_then(|v| v.as_str()) {
            Some(text) => STANDARD
                .decode(text)
                .map(Into::into)
                .map_err(|error| format!("the file is not base64: {error}")),
            None => Err("the file must be sent as raw bytes or as base64".to_owned()),
        },
    }
}

/// Hands the backend a file, or a part of one, sent as the body of the call
/// ([`part_of`]). A `dirac-stage-id` header adds to the file of that ID; a
/// `dirac-stage-more` header says that more follows. Answers with the ID.
#[tauri::command]
async fn stage<R: Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, HostState>,
    request: Request<'_>,
) -> Result<FileRef, String> {
    let data = part_of(request.body())?;
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
    };
    state.stage_part(
        webview.label(),
        header(STAGE_ID),
        header(STAGE_MORE).is_some_and(|more| more == "1"),
        header(STAGE_SIZE).and_then(|size| size.parse().ok()),
        &data,
    )
}

/// How the data on this device is kept, for the settings: encrypted with a
/// key in the system's secret store, or not and why. Never the key.
#[tauri::command]
fn store_encryption(state: State<'_, HostState>) -> Encryption {
    state.process.encryption()
}

/// At the user's word, moves the data on this device that no key opens
/// aside (the start said so), so that the app starts afresh and a new
/// sign-in can follow. Nothing is deleted; answers the folder it went to.
#[tauri::command]
async fn set_aside_unreadable_data(state: State<'_, HostState>) -> Result<String, String> {
    state
        .process
        .set_aside_unreadable()
        .await
        .map(|folder| folder.display().to_string())
}

/// What the event that tells every page of the app (its window and its
/// browser tabs) that what the pages keep has changed is called: its
/// payload is the writer's own name for itself (`from`), `clear` and the
/// `changes`, so that every other page takes them as a browser's other tabs
/// take another tab's.
pub const PAGE_STORAGE_CHANGED: &str = "page-storage-changed";

/// Everything the page keeps between starts (`Process::page_storage`), or
/// None where the page keeps it in the webview. Fails as the backend's start
/// does when the data cannot be opened.
pub(crate) async fn load_page_storage(
    state: &HostState,
) -> Result<Option<Vec<(String, String)>>, String> {
    let Some(storage) = state.process.page_storage().await? else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || storage.load())
        .await
        .map_err(|error| error.to_string())?
        .map(Some)
}

#[tauri::command]
async fn page_storage_load(
    state: State<'_, HostState>,
) -> Result<Option<Vec<(String, String)>>, String> {
    load_page_storage(&state).await
}

/// Applies a page's changes to what the pages keep: every item removed
/// first when `clear`, then `changes` in order (a value of None removes an
/// item); then tells every page ([`PAGE_STORAGE_CHANGED`]).
pub(crate) async fn write_page_storage<R: Runtime>(
    app: &AppHandle<R>,
    state: &HostState,
    clear: bool,
    changes: Vec<dirac_core::page_storage::Change>,
    from: Option<String>,
) -> Result<(), String> {
    let Some(storage) = state.process.page_storage().await? else {
        return Err("the page keeps its storage in the webview".to_owned());
    };
    let root = state.process.root().to_owned();
    let writing = webview_storage::PAGE_WRITES.start();
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _writing = writing;
        // Every page hears the writes in the order they were made, so that
        // each ends with what the storage holds.
        static ORDER: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _order = ORDER
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        storage.write(clear, &changes)?;
        webview_storage::note_moved(&root, &webview_storage::LOCAL_STORAGE);
        let _ = app.emit(
            PAGE_STORAGE_CHANGED,
            serde_json::json!({ "from": from, "clear": clear, "changes": changes }),
        );
        Ok::<_, String>(())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn page_storage_write<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, HostState>,
    clear: bool,
    changes: Vec<dirac_core::page_storage::Change>,
    from: Option<String>,
) -> Result<(), String> {
    write_page_storage(&app, &state, clear, changes, from).await
}

/// Runs `work` on what the page is sending (`Process::page_journal`). The
/// app's end waits for it, as it does for the page's storage.
async fn with_page_journal<T: Send + 'static>(
    state: &HostState,
    work: impl FnOnce(&dirac_core::page_journal::PageJournal) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let Some(journal) = state.process.page_journal().await? else {
        return Err("the page keeps what it is sending in the webview".to_owned());
    };
    let working = webview_storage::PAGE_WRITES.start();
    tauri::async_runtime::spawn_blocking(move || {
        let _working = working;
        work(&journal)
    })
    .await
    .map_err(|error| error.to_string())?
}

/// What the page wrote down of what it is sending, without the files'
/// contents (`page_journal_part`).
#[tauri::command]
async fn page_journal_load(
    state: State<'_, HostState>,
) -> Result<dirac_core::page_journal::Kept, String> {
    with_page_journal(&state, |journal| journal.load()).await
}

/// Keeps one part of a file, the body of the call ([`part_of`]), under the
/// key and number its headers name; the key is percent-encoded.
#[tauri::command]
async fn page_journal_put_part(
    state: State<'_, HostState>,
    request: Request<'_>,
) -> Result<(), String> {
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .ok_or_else(|| format!("no {name}"))
    };
    let file = percent_encoding::percent_decode_str(header(JOURNAL_FILE)?)
        .decode_utf8()
        .map_err(|error| error.to_string())?
        .into_owned();
    let part = header(JOURNAL_PART)?
        .parse()
        .map_err(|_| "not a part's number".to_owned())?;
    let data = part_of(request.body())?.into_owned();
    with_page_journal(&state, move |journal| journal.put_part(&file, part, &data)).await
}

/// One part of a file, as raw bytes: none of them past the last.
#[tauri::command]
async fn page_journal_part(
    state: State<'_, HostState>,
    file: String,
    part: u32,
) -> Result<tauri::ipc::Response, String> {
    with_page_journal(&state, move |journal| journal.part(&file, part))
        .await
        .map(|data| tauri::ipc::Response::new(data.unwrap_or_default()))
}

/// Applies the page's changes to what it wrote down, all or none.
#[tauri::command]
async fn page_journal_apply(
    state: State<'_, HostState>,
    changes: Vec<dirac_core::page_journal::Change>,
) -> Result<(), String> {
    with_page_journal(&state, move |journal| journal.apply(&changes)).await
}

/// The page's databases in the webview hold nothing the page still needs:
/// what it was sending has moved to the backend, or there was none.
#[tauri::command]
async fn page_journal_moved(state: State<'_, HostState>) -> Result<(), String> {
    let root = state.process.root().to_owned();
    with_page_journal(&state, move |_| {
        webview_storage::note_moved(&root, &webview_storage::DATABASES);
        Ok(())
    })
    .await
}

/// Reserves a file for the backend to fill with what it makes for the user
/// (`crypto.exportKeys` with `into`), for this page alone to `save` as
/// `staged`. The page never holds what the backend puts there. A reload or
/// the window's end drops it, filled or not.
#[tauri::command]
fn reserve_file<R: Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, HostState>,
) -> Result<FileRef, String> {
    Ok(state.reserve_file(state.owner(webview.label())?))
}

/// The settings page tells which account's Developer Tools page it shows
/// with the switch on (`None`: none). Its own permission, with
/// `copy_access_token`, outside the plugin's default set.
#[tauri::command]
fn show_developer_tools<R: Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, HostState>,
    account: Option<String>,
) -> Result<(), String> {
    state.show_developer_tools(webview.label(), account)
}

/// Copies an account's access token to the system clipboard without
/// returning it to the page: only the account whose Developer Tools page
/// the window shows with the switch on (`show_developer_tools`).
#[tauri::command]
async fn copy_access_token<R: Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, HostState>,
    account: String,
) -> Result<(), String> {
    let backend = state.backend().await?;
    state.may_copy_access_token(webview.label(), &account)?;
    copy_token(webview.app_handle(), &backend, &account)
}

/// Has the backend copy `account`'s access token to the system clipboard,
/// for the window or a browser tab: the page is never given it.
pub(crate) fn copy_token<R: Runtime>(
    app: &AppHandle<R>,
    backend: &Backend,
    account: &str,
) -> Result<(), String> {
    backend
        .copy_access_token(account, |token| {
            #[cfg(target_os = "android")]
            let copied = app
                .state::<documents::Documents<R>>()
                .copy_sensitive_text(&token);
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            let copied = {
                use tauri_plugin_clipboard_manager::ClipboardExt;
                app.clipboard().write_secret(token)
            };
            #[cfg(target_os = "ios")]
            let copied: Result<(), ()> = {
                let _ = (app, token);
                Err(())
            };
            copied.map_err(|_| {
                dirac_protocol::BackendError::internal("could not write to the clipboard")
            })
        })
        .map_err(|error| error.message)
}

/// Makes a handle to download the attachment at `src`, a `dirac-media`
/// address, with: good for this page and the account's current session
/// only, and for one download and save. `size` is the size the event gives,
/// which the file must have.
#[tauri::command]
async fn begin_download<R: Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, HostState>,
    src: String,
    size: Option<u64>,
) -> Result<String, String> {
    let backend = state.backend().await?;
    let owner = state.owner(webview.label())?;
    state.saves.begin(&backend, owner, &src, size)
}

/// Downloads the attachment of the handle `id` into the app's cache.
/// Progress arrives on `progress`. Answers when the file is complete, with
/// its size and, for pictures, sound and video, its media type.
#[tauri::command]
async fn download<R: Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, HostState>,
    id: String,
    progress: Channel<save::Progress>,
) -> Result<save::Downloaded, String> {
    let backend = state.backend().await?;
    let owner = state.owner(webview.label())?;
    state
        .saves
        .download(&webview, &backend, &owner, &id, |p| {
            let _ = progress.send(p);
        })
        .await
}

/// Saves the download of the handle `id`, or, when `staged` is given, the
/// file this page staged under that ID, as `name`: where the user picks in
/// the Save dialog, or with `destination: "downloads"` in the download
/// folder where the platform allows. Staged bytes the page calls `secret`
/// (a recovery key, exported keys) are saved readable by the user alone on
/// Linux and macOS; on Windows, and through Android's document picker, the
/// file takes the access of the place it is saved in.
/// Answers `"saved"`, or `"dismissed"` when the user closed the dialog.
#[tauri::command]
async fn save<R: Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, HostState>,
    id: Option<String>,
    staged: Option<String>,
    secret: Option<bool>,
    name: String,
    destination: save::Destination,
) -> Result<save::Saved, String> {
    let owner = state.owner(webview.label())?;
    match (id, staged) {
        (Some(id), None) => {
            state
                .saves
                .save_download(&webview, &owner, &id, &name, destination)
                .await
        }
        (None, Some(staged)) => {
            let bytes = state.take_staged(&owner, &staged).await?;
            let (_stop, stopped) = tokio::sync::watch::channel(false);
            save::save(
                &webview,
                if secret == Some(true) {
                    save::Content::Secret(bytes)
                } else {
                    save::Content::Bytes(bytes)
                },
                &name,
                destination,
                stopped,
            )
            .await
        }
        _ => Err("name either a download or a staged file".to_owned()),
    }
}

/// Stops what the handle `id` is doing (downloading, waiting or saving) and
/// removes what it downloaded.
#[tauri::command]
fn cancel_save<R: Runtime>(webview: tauri::Webview<R>, state: State<'_, HostState>, id: String) {
    if let Ok(owner) = state.owner(webview.label()) {
        state.saves.cancel(&owner, &id);
    }
}

/// Drops a file this page is staging or staged and that no command took:
/// the page gave up on it. Any other ID is left as it is.
#[tauri::command]
fn discard<R: Runtime>(webview: tauri::Webview<R>, state: State<'_, HostState>, id: String) {
    state.discard(webview.label(), &id);
}

/// Hands the backend a file shared to the app, by the ID the share target
/// gave its copy. Answers with the ID a command names it by.
#[tauri::command]
async fn stage_share(state: State<'_, HostState>, share: String) -> Result<FileRef, String> {
    state.stage_share(&share)
}

/// Bytes to write over a shared file from `start`: `length` zeros unless
/// `bytes` (base64) is given.
#[derive(serde::Deserialize)]
struct ShareChange {
    start: u64,
    length: u64,
    bytes: Option<String>,
}

/// Changes the app's copy of a file shared to it, by its ID, before
/// [`stage_share`] hands it over.
#[tauri::command]
async fn amend_share(
    state: State<'_, HostState>,
    share: String,
    changes: Vec<ShareChange>,
) -> Result<(), String> {
    state.amend_share(&share, &changes)
}

/// Removes the folder of the app's cache where builds that staged files on
/// disk kept them (`staging`): a file such a build left after a crash holds
/// what was being attached, unencrypted. Files are staged in memory now, so
/// nothing writes there; the rest of the cache is left as it is.
fn remove_legacy_staging(cache: &std::path::Path) {
    let staging = cache.join("staging");
    match std::fs::remove_dir_all(&staging) {
        Ok(()) => tracing::info!("removed the files an earlier version staged on disk"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            tracing::warn!(%error, "could not remove the files an earlier version staged")
        }
    }
}

/// How long a starting app on Android waits for the lock on its data folder
/// as it sets up: an app that restarts (the Restart command) starts its
/// successor just before it exits. On a desktop the backend's start waits
/// instead (`process::ENDING_COPY_PATIENCE`), with the window open.
#[cfg_attr(desktop, allow(dead_code))]
pub(crate) const ROOT_LOCK_PATIENCE: std::time::Duration = std::time::Duration::from_secs(10);

/// Makes the backend's folder, readable by the user alone on a desktop's
/// Unix: it holds the accounts' sessions and keys. Only a folder that cannot
/// be made stops the app; one that cannot be made private is logged and used.
pub(crate) fn prepare_root(root: &std::path::Path) -> std::io::Result<()> {
    #[cfg(all(unix, not(any(target_os = "android", target_os = "ios"))))]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(root)?;
        match keep_private(root) {
            Ok(Privacy::Private) => {}
            Ok(Privacy::Linked) => tracing::warn!(
                root = %root.display(),
                "the backend's folder is a link: what it leads to is not changed, so other users of this computer may be able to read sessions and keys there"
            ),
            Ok(Privacy::Unenforced) => tracing::warn!(
                root = %root.display(),
                "the file system of the backend's folder does not keep it private: other users of this computer may be able to read sessions and keys there"
            ),
            Err(err) => tracing::warn!(
                root = %root.display(),
                %err,
                "could not make the backend's folder private"
            ),
        }
        Ok(())
    }
    // Android and iOS keep each app's data from the others already.
    #[cfg(not(all(unix, not(any(target_os = "android", target_os = "ios")))))]
    std::fs::create_dir_all(root)
}

/// What became of the backend's folder at start.
#[cfg(all(unix, not(any(target_os = "android", target_os = "ios"))))]
#[derive(Debug, PartialEq, Eq)]
enum Privacy {
    /// Only the user can open it.
    Private,
    /// It is a link, and what it leads to is left as it is: it may be a
    /// folder the user shares on purpose.
    Linked,
    /// Its file system keeps no owner-only access (some network and
    /// removable file systems): the change did not hold.
    Unenforced,
}

/// Closes a folder an earlier version left open to other users. The folder
/// is opened without following a link and changed through what was opened,
/// so nothing put in its place meanwhile is changed instead. A folder that is
/// a link is never followed: what it leads to is not changed.
#[cfg(all(unix, not(any(target_os = "android", target_os = "ios"))))]
fn keep_private(root: &std::path::Path) -> std::io::Result<Privacy> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
    // Opening a link with O_NOFOLLOW fails differently from one system to
    // another, so a link is told apart before.
    if std::fs::symlink_metadata(root)?.file_type().is_symlink() {
        return Ok(Privacy::Linked);
    }
    let folder = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW)
        .open(root)?;
    let meta = folder.metadata()?;
    // SAFETY: geteuid has no preconditions and cannot fail.
    if meta.uid() != unsafe { libc::geteuid() } {
        return Err(std::io::Error::other("the folder belongs to another user"));
    }
    if meta.permissions().mode() & 0o077 == 0 {
        return Ok(Privacy::Private);
    }
    folder.set_permissions(std::fs::Permissions::from_mode(0o700))?;
    if folder.metadata()?.permissions().mode() & 0o077 != 0 {
        return Ok(Privacy::Unenforced);
    }
    Ok(Privacy::Private)
}

pub(crate) fn default_device_name() -> String {
    let os = match std::env::consts::OS {
        "windows" => "Windows",
        "macos" => "macOS",
        "linux" => "Linux",
        "android" => "Android",
        "ios" => "iOS",
        other => other,
    };
    format!("Dirac on {os}")
}

/// The runtime everything async in the app runs on, the backend and Tauri
/// alike ([`dirac_core::runtime`]): owned here for the life of the process.
static RUNTIME: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();

/// Lets a session renewal under way be stored and none start after it, for
/// at most `budget`; whether nothing is left to be stored.
pub(crate) fn close_renewals(backend: Backend, budget: std::time::Duration) -> bool {
    ends_within(async move { backend.close_renewals().await }, budget)
}

/// Whether `work` ends within `budget`. Asked on this thread first: what has
/// nothing to wait for (no renewal is under way) ends there and then, also
/// while the runtime's own threads hang. Nor does the end of `budget` need
/// them. Past it `work` goes on.
fn ends_within(
    work: impl Future<Output = ()> + Send + 'static,
    budget: std::time::Duration,
) -> bool {
    use futures_util::FutureExt;

    let mut work = work.boxed();
    if (&mut work).now_or_never().is_some() {
        return true;
    }
    let (ended, wait) = std::sync::mpsc::channel();
    tauri::async_runtime::spawn(async move {
        work.await;
        let _ = ended.send(());
    });
    wait.recv_timeout(budget).is_ok()
}

/// Ends the backend as the app ends: what the page wrote is kept, a session
/// renewal under way is let finish and be stored, and the syncs end their
/// requests. Once only; after it the app must end. For the app's exit, and
/// before anything else ends the process (an installer taking over). Asked
/// again meanwhile (the app is quit while an update waits here), it returns
/// once that is done: the process ends after it.
pub fn end<R: Runtime>(app: &AppHandle<R>) {
    static ENDED: std::sync::Once = std::sync::Once::new();
    // Also after a panic in it, which must not keep the app from ending.
    ENDED.call_once_force(|_| end_backend(app));
}

fn end_backend<R: Runtime>(app: &AppHandle<R>) {
    // What the page wrote just before its window closed is kept.
    if !webview_storage::PAGE_WRITES.wait(std::time::Duration::from_secs(3)) {
        tracing::warn!("a write of the page's storage was still under way as the app ended");
    }
    let Some(state) = app.try_state::<HostState>() else {
        return;
    };
    if let Some(backend) = state.process.started().cloned() {
        // A session renewal under way is let finish and be stored first,
        // and none starts after it: the homeserver may already have spent
        // the refresh token it carries.
        if !close_renewals(backend.clone(), dirac_core::RENEWAL_PATIENCE) {
            tracing::warn!("a session renewal was still under way as the app ended");
        }
        // The stores survive a hard stop, and what was on its way goes out
        // in the next run; this lets the syncs end their requests cleanly,
        // and what is under way reach the stores. On a worker, whose stack the backend's work
        // fits, not on the thread that ends the app; dropped where it
        // stands when the time is up.
        let mut shutdown = tauri::async_runtime::spawn(async move { backend.shutdown().await });
        tauri::async_runtime::block_on(async {
            let in_time =
                tokio::time::timeout(std::time::Duration::from_secs(2), &mut shutdown).await;
            if in_time.is_err() {
                shutdown.abort();
            }
        });
    }
}

/// Where the app was started by itself as the worker that makes thumbnails
/// (`dirac_core::prefetch::thumbnail`), runs that and ends the process.
/// Called before anything else, so that nothing of the app has started: the
/// worker shuts itself in, and may do next to nothing from then on. On
/// Windows the worker is another program (`process::thumbnail_worker`).
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn run_as_thumbnail_worker() {
    if let Some(ended) = dirac_core::prefetch::thumbnail::run_as_worker(std::env::args_os()) {
        // Not `exit`: what the app's libraries do at the end of a process
        // is not allowed in here. The answer is written out already.
        // SAFETY: ends this process at once.
        unsafe { libc::_exit(ended) };
    }
}

/// Configures glibc's allocator on Linux to limit per-thread arena growth and
/// return larger allocations directly to the OS. Call once at startup before
/// spawning worker threads.
pub fn tune_allocator() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        static TUNED: std::sync::Once = std::sync::Once::new();
        TUNED.call_once(|| {
            // SAFETY: `mallopt` is thread-safe with valid glibc constants and
            // takes plain integer parameters; best-effort return value ignored.
            unsafe {
                libc::mallopt(libc::M_ARENA_MAX, 2);
                libc::mallopt(libc::M_MMAP_THRESHOLD, 128 * 1024);
            }
        });
    }
}

/// Asks glibc on Linux to return free heap pages back to the OS.
pub fn trim_allocator() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        // SAFETY: `malloc_trim(0)` is safe to call from any thread in glibc.
        unsafe {
            libc::malloc_trim(0);
        }
    }
}

/// Gives Tauri the backend's runtime, whose threads have the stack the
/// backend needs, instead of the default one Tauri would make. The app
/// calls it first thing, before it builds anything of Tauri's: once Tauri
/// has made its own runtime, it cannot be given another. Any thread may
/// call it, several at once (the activity's start and a push's): the first
/// makes the runtime and gives it to Tauri before any call returns; the
/// others wait for that, then do nothing.
pub fn install_runtime() {
    tune_allocator();
    RUNTIME.get_or_init(|| {
        let runtime = dirac_core::runtime::runtime().expect("the backend's runtime starts");
        tauri::async_runtime::set(runtime.handle().clone());
        runtime
    });
}

/// The plugin. The backend starts with the app and runs until it exits.
pub fn init<R: Runtime>(options: Options) -> TauriPlugin<R> {
    Builder::new(NAME)
        .invoke_handler(tauri::generate_handler![
            connect,
            send,
            stage,
            discard,
            reserve_file,
            show_developer_tools,
            copy_access_token,
            begin_download,
            download,
            save,
            cancel_save,
            stage_share,
            amend_share,
            store_encryption,
            set_aside_unreadable_data,
            page_storage_load,
            page_storage_write,
            page_journal_load,
            page_journal_put_part,
            page_journal_part,
            page_journal_apply,
            page_journal_moved,
            probe,
            restart,
            take_carry
        ])
        .register_asynchronous_uri_scheme_protocol(MEDIA_SCHEME, |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let label = ctx.webview_label();
            // The page's own messages: the key it was given proves the page,
            // and the answer must not wait on the webview (`window.url()`
            // asks Android's looper, the way that may be what failed).
            if request.uri().path() == "/link/take" {
                take_link(&app, label, &request, responder);
                return;
            }
            let page = app
                .get_webview_window(label)
                .and_then(|window| window.url().ok());
            let origins = app.try_state::<media::AppOrigins>();
            let origins = origins.as_ref().map_or(&[][..], |origins| &origins.0[..]);
            let origin = match media::allowed(label, page.as_ref(), origins) {
                Ok(origin) => origin,
                Err((status, why)) => {
                    tracing::warn!(%label, status, "refused media");
                    responder.respond(media::failure(status, why));
                    return;
                }
            };
            if let Some(share) = request.uri().path().strip_prefix("/share/") {
                let share = share.to_owned();
                if let Some(answer) = media::not_a_read(request.method()) {
                    responder.respond(media::for_origin(answer, &origin));
                    return;
                }
                let head = request.method() == tauri::http::Method::HEAD;
                let range = request
                    .headers()
                    .get(tauri::http::header::RANGE)
                    .map(|v| v.to_str().unwrap_or("").to_owned());
                tauri::async_runtime::spawn(async move {
                    let path = app.state::<HostState>().share_path(&share);
                    let answer = match path {
                        Ok(path) => tauri::async_runtime::spawn_blocking(move || {
                            media::shared_file(&path, head, range.as_deref())
                        })
                        .await
                        .unwrap_or_else(|error| media::failure(500, &error.to_string())),
                        Err(why) => media::failure(404, &why),
                    };
                    responder.respond(media::for_origin(answer, &origin));
                });
                return;
            }
            let work = async move {
                let state = app.state::<HostState>();
                match state.backend().await {
                    Ok(backend) => media::respond(&backend, &state.media, &request).await,
                    Err(error) => media::failure(503, &error),
                }
            };
            tauri::async_runtime::spawn(async move {
                let answer = media::in_time(work, media::ANSWER_WITHIN).await;
                responder.respond(media::for_origin(answer, &origin));
            });
        })
        .setup(move |app, _api| {
            let root = match options.data_dir.clone() {
                Some(dir) => dir,
                None => app.path().app_data_dir()?.join("backend"),
            };
            // WebView2 keeps the data folder it is given (by default the
            // app's local data folder) under `EBWebView`.
            #[cfg(windows)]
            if store_key::ENCRYPTS_HERE
                && let Ok(webview_data) = app.path().app_local_data_dir()
            {
                for kept in [webview_storage::LOCAL_STORAGE, webview_storage::DATABASES] {
                    webview_storage::clear_old(&root, &webview_data, &kept);
                }
            }
            // On Android the process may have started for a push, with the
            // backend already set up there (`android.rs`): the app then uses
            // that one, and the window shows it is on screen.
            let (process, made) = process::get_or_make(|| {
                // Before any client exists: every https connection needs it.
                // Without it the verifier would panic at the first one, the
                // automatic sync of a saved account included, so the backend
                // does not start and the page says why.
                #[cfg(target_os = "android")]
                let tls = android::remember_from_activity().and_then(|()| tls::init());
                #[cfg(target_os = "android")]
                if let Err(error) = &tls {
                    tracing::error!(%error, "certificate checks could not be set up");
                }
                let device_name = options
                    .device_name
                    .clone()
                    .unwrap_or_else(default_device_name);
                // The key of the stores, in the system's secret store under
                // the app's identifier: the test app's is its own.
                // Where this build does not encrypt yet (`ENCRYPTS_HERE`) there
                // is none, and the data stays as it is.
                #[cfg(desktop)]
                let secrets = store_key::system_secret_store(&app.config().identifier);
                #[cfg(not(desktop))]
                let secrets = None;
                let process = process::Process::new(
                    root.clone(),
                    device_name,
                    options.proxy.clone(),
                    secrets,
                )?;
                #[cfg(desktop)]
                let process = if store_key::ENCRYPTS_HERE {
                    process
                } else {
                    process.not_encrypted_yet()
                }
                .copying_thumbnail_worker_to(options.thumbnail_worker_copy.clone());
                #[cfg(target_os = "android")]
                let process = match tls {
                    Ok(()) => process,
                    Err(_) => process.unusable(NO_SECURE_CONNECTIONS),
                };
                // Whatever else opens the stores takes the same lock first.
                // On a desktop the backend's start waits for it instead
                // (`Process::backend`), and the window opens meanwhile: the
                // copy that holds it may be one still ending.
                #[cfg(not(desktop))]
                process.take_root_lock(ROOT_LOCK_PATIENCE);
                #[cfg(desktop)]
                process.take_root_lock(std::time::Duration::ZERO);
                Ok::<_, std::io::Error>(process)
            })?;
            // The activity of a process started for a push uses its
            // backend. On Android the activity's own resume says when the
            // app is on screen (`process::set_on_screen`), here as anywhere.
            if !made && process.root() != root {
                tracing::error!(
                    running = %process.root().display(),
                    app = %root.display(),
                    "the backend started without a window keeps its data elsewhere than the app would"
                );
            }
            // Single sign-on opens the system's browser, which comes back
            // to the backend on a loopback address.
            let opener = app.clone();
            #[cfg(target_os = "ios")]
            {
                drop(opener);
                process.set_opener(Arc::new(ios::open_sheet));
                ios::keep_out_of_backups(&root);
                ios::follow(process.clone());
            }
            #[cfg(not(target_os = "ios"))]
            process.set_opener(Arc::new(move |url: &str| {
                use tauri_plugin_opener::OpenerExt;
                opener
                    .opener()
                    .open_url(url, None::<&str>)
                    .map_err(|error| error.to_string())
            }));
            // Downloads wait in the cache until they are saved.
            let cache = app.path().app_cache_dir()?;
            remove_legacy_staging(&cache);
            let downloads = cache.join("downloads");
            // Android's share target copies what is shared to the app here
            // (`Context.getCacheDir()`, which is the app's cache directory).
            let shares = cfg!(target_os = "android")
                .then(|| app.path().app_cache_dir().map(|dir| dir.join("shares")))
                .transpose()?;
            app.manage(RestartCarry(
                app.path()
                    .app_data_dir()
                    .ok()
                    .map(|dir| dir.join("restart-carry.json")),
            ));
            let state = HostState::new(process, downloads, shares);
            state.saves.clean();
            app.manage(state);
            // Where the Save dialog opens (`save.rs`).
            #[cfg(desktop)]
            app.manage(save::LastFolder(
                app.path().app_data_dir()?.join("save-folder.json"),
            ));
            // The app in browser tabs: listening again only if it was used
            // and not turned off (`browser.rs`).
            #[cfg(desktop)]
            {
                app.manage(browser::Browser::new(
                    &app.path().app_data_dir()?,
                    options.no_tabs_certificate,
                ));
                browser::bridge(app);
                browser::resume(app);
            }
            // Writes a document the Save dialog picked (`save.rs`).
            #[cfg(target_os = "android")]
            app.manage(documents::Documents::register(&_api)?);
            let config = app.config();
            let origins = config
                .app
                .windows
                .iter()
                .find(|window| window.label == media::MAIN_WEBVIEW)
                .map(|window| {
                    let frontend_url = match &config.build.frontend_dist {
                        Some(tauri::utils::config::FrontendDist::Url(url)) => Some(url),
                        _ => None,
                    };
                    media::app_origins(
                        &window.url,
                        config.build.dev_url.as_ref(),
                        frontend_url,
                        media::Build {
                            dev: tauri::is_dev(),
                            proxied_dev_server: tauri::is_dev()
                                && cfg!(any(target_os = "android", target_os = "ios")),
                            https: window.use_https_scheme,
                            own_scheme_over_http: media::Build::OWN_SCHEME_OVER_HTTP,
                        },
                    )
                })
                .unwrap_or_default();
            tracing::debug!(?origins, "media goes to the app's page at");
            app.manage(media::AppOrigins(origins));
            // Accounts start syncing with the app, before any window asks.
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Some((low, high)) = dirac_core::runtime::thread_stack() {
                    tracing::info!(bytes = high - low, "the backend's threads have this stack");
                }
                if let Err(error) = handle.state::<HostState>().backend().await {
                    tracing::error!(%error, "the backend did not start");
                }
            });
            Ok(())
        })
        // A page that starts loading is a new page: until it connects, it
        // owns nothing the page before it made.
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                webview
                    .app_handle()
                    .state::<HostState>()
                    .disconnect(webview.label());
            }
        })
        .on_event(|app, event| match event {
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::Destroyed,
                ..
            } => {
                app.state::<HostState>().disconnect(label);
            }
            // On Android the process outlives its last window: a push may be
            // handled in it, and the next activity opens the window again.
            // Only an exit the app asks for (a restart) ends it.
            #[cfg(target_os = "android")]
            RunEvent::ExitRequested {
                code: None, api, ..
            } => {
                tracing::info!("the last window closed; the app keeps running");
                api.prevent_exit();
            }
            RunEvent::Exit => end(app),
            _ => {}
        })
        .build()
}

/// What the page says when the backend cannot check certificates in this
/// process (`tls.rs`); the log has the detail.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) const NO_SECURE_CONNECTIONS: &str =
    "Dirac could not set up secure connections on this device.";

#[cfg(test)]
mod tests {
    use dirac_core::host::Host;

    use super::*;

    #[test]
    fn attaching_to_a_paused_backend_orders_the_pause_before_resume() {
        let state = Mutex::new(process::Background::default());
        state.lock().unwrap().paused = true;
        let mut applied = None;
        process::Background::apply(&state, |paused| {
            // Resume needs this lock to publish foreground. It cannot get
            // ahead of a pause that has already read the background state.
            assert!(state.try_lock().is_err());
            applied = Some(paused);
        });
        assert_eq!(applied, Some(true));
    }

    /// With nothing to wait for it needs no thread of the runtime, and one
    /// that hangs does not hold it past its time.
    #[test]
    fn work_is_waited_for_only_while_it_is_under_way() {
        use std::time::{Duration, Instant};
        const LONG: Duration = Duration::from_secs(60);
        const SHORT: Duration = Duration::from_millis(100);

        let (end, ended) = tokio::sync::oneshot::channel::<()>();
        let waiter =
            std::thread::spawn(move || ends_within(async move { drop(ended.await) }, LONG));
        std::thread::sleep(SHORT);
        assert!(!waiter.is_finished(), "it did not wait");
        end.send(()).unwrap();
        assert!(waiter.join().unwrap());

        let since = Instant::now();
        assert!(!ends_within(std::future::pending(), SHORT));
        // Blocks the thread it runs on, as a backend that hangs does.
        let hangs = async {
            tokio::task::yield_now().await;
            std::thread::sleep(Duration::from_secs(3));
        };
        assert!(!ends_within(hangs, SHORT));
        assert!(ends_within(async {}, Duration::ZERO));
        assert!(since.elapsed() < Duration::from_secs(2));
    }

    fn test_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dirac-host-tauri-{}",
            dirac_core::util::random_id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn state_of(process: process::Process, dir: &std::path::Path) -> HostState {
        HostState::new(
            Arc::new(process),
            dir.join("downloads"),
            Some(dir.join("shares")),
        )
    }

    fn state() -> (HostState, PathBuf) {
        let dir = test_dir();
        let process = process::Process::with_host(DirHost::new(&dir, "Dirac test"), dir.clone());
        (state_of(process, &dir), dir)
    }

    #[cfg(all(unix, not(any(target_os = "android", target_os = "ios"))))]
    #[test]
    fn the_backend_s_data_is_the_user_s_alone() {
        use std::os::unix::fs::PermissionsExt;
        let (_, dir) = state();
        let mode = |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        let open = |p: &std::path::Path| {
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap()
        };
        let fresh = dir.join("fresh").join("backend");
        prepare_root(&fresh).unwrap();
        assert_eq!(mode(&fresh), 0o700);
        // A directory made before, readable by everyone, is closed too.
        let old = dir.join("old");
        std::fs::create_dir_all(&old).unwrap();
        open(&old);
        prepare_root(&old).unwrap();
        assert_eq!(mode(&old), 0o700);
        assert_eq!(keep_private(&old).unwrap(), Privacy::Private);
        // A folder that is a link: what it leads to may be shared on
        // purpose, so it is left as it is, and the app says why.
        let target = dir.join("target");
        std::fs::create_dir_all(&target).unwrap();
        open(&target);
        let linked = dir.join("linked");
        std::os::unix::fs::symlink(&target, &linked).unwrap();
        prepare_root(&linked).unwrap();
        assert_eq!(mode(&target), 0o755);
        assert_eq!(keep_private(&linked).unwrap(), Privacy::Linked);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(all(unix, not(any(target_os = "android", target_os = "ios"))))]
    #[test]
    fn a_folder_that_cannot_be_made_private_does_not_stop_the_app() {
        use std::os::unix::fs::PermissionsExt;
        // `/` belongs to another user: it is used as it is, and left alone.
        let before = std::fs::metadata("/").unwrap().permissions().mode();
        if unsafe { libc::geteuid() } != 0 {
            prepare_root(std::path::Path::new("/")).unwrap();
            assert!(keep_private(std::path::Path::new("/")).is_err());
        }
        assert_eq!(std::fs::metadata("/").unwrap().permissions().mode(), before);
    }

    /// What the app spawns through Tauri runs on the backend's runtime,
    /// with its stack. In a process of its own: Tauri takes a runtime only
    /// before anything has used its default one, which another test in this
    /// one may have.
    #[test]
    fn tauri_tasks_run_with_the_backends_stack() {
        const ALONE: &str = "DIRAC_HOST_TAURI_RUNTIME_TEST";
        if std::env::var_os(ALONE).is_none() {
            // Each in a process of its own, where nothing has started a
            // runtime yet: the first calls race each other every time.
            for _ in 0..20 {
                let run = std::process::Command::new(std::env::current_exe().unwrap())
                    .args([
                        "tests::tauri_tasks_run_with_the_backends_stack",
                        "--exact",
                        "--nocapture",
                    ])
                    .env(ALONE, "1")
                    .output()
                    .unwrap();
                let out = String::from_utf8_lossy(&run.stdout);
                assert!(
                    run.status.success() && out.contains("1 passed"),
                    "{out}{}",
                    String::from_utf8_lossy(&run.stderr)
                );
            }
            return;
        }
        // The activity's start and pushes, at the same moment: each goes on
        // to use Tauri's runtime at once, which must be the backend's.
        let ready = Arc::new(std::sync::Barrier::new(16));
        let callers: Vec<_> = (0..16)
            .map(|_| {
                let ready = ready.clone();
                std::thread::spawn(move || {
                    ready.wait();
                    install_runtime();
                    tauri::async_runtime::block_on(tauri::async_runtime::spawn(async {
                        dirac_core::runtime::thread_stack()
                    }))
                    .unwrap()
                })
            })
            .collect();
        for caller in callers {
            if let Some((low, high)) = caller.join().expect("no caller panicked") {
                assert!(high - low >= dirac_core::runtime::THREAD_STACK);
            }
        }
    }

    #[tokio::test]
    async fn an_unusable_backend_never_starts_and_says_why() {
        let dir = test_dir();
        let process = process::Process::with_host(DirHost::new(&dir, "Dirac test"), dir.clone())
            .unusable(NO_SECURE_CONNECTIONS);
        let state = state_of(process, &dir);
        for _ in 0..2 {
            assert_eq!(
                state.backend().await.err().as_deref(),
                Some(NO_SECURE_CONNECTIONS)
            );
        }
        assert!(state.process.started().is_none(), "nothing was started");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A copy of the app opened while the one before still ends (it lets a
    /// session renewal be stored first) waits for it, and then starts.
    #[tokio::test]
    async fn a_backend_whose_folder_is_in_use_starts_once_it_is_free() {
        let (state, dir) = state();
        let other = std::fs::File::create_new(dir.join("stores.lock")).unwrap();
        other.lock().expect("the folder's lock");
        let starting = state.process.clone();
        let mut started = tokio::spawn(async move { starting.backend().await.map(|_| ()) });
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        assert!(!started.is_finished(), "the start waits for the other copy");
        assert!(state.process.started().is_none(), "nothing was started");
        assert!(!state.host.opens_stores_alone());

        // Release explicitly: a sibling test may have forked while this
        // descriptor was open, and close-on-exec only runs after the fork.
        other.unlock().expect("released the folder's lock");
        tokio::time::timeout(std::time::Duration::from_secs(10), &mut started)
            .await
            .expect("started once the other copy let go")
            .unwrap()
            .expect("started");
        assert!(state.host.opens_stores_alone());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A folder another copy keeps past the patience: the start fails, and
    /// says why, and the next start (Retry) succeeds once it is free.
    #[tokio::test]
    async fn a_backend_whose_folder_stays_in_use_says_so() {
        let dir = test_dir();
        let process = process::Process::with_host(DirHost::new(&dir, "Dirac test"), dir.clone())
            .with_lock_patience(std::time::Duration::from_millis(200));
        let state = state_of(process, &dir);
        let other = std::fs::File::create_new(dir.join("stores.lock")).unwrap();
        other.lock().expect("the folder's lock");
        for _ in 0..2 {
            let error = state.backend().await.err().expect("not started");
            assert!(error.starts_with("Another copy of Dirac"), "{error}");
        }
        assert!(state.process.started().is_none(), "nothing was started");
        other.unlock().expect("released the folder's lock");
        state.backend().await.expect("started");
        assert!(state.host.opens_stores_alone());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn files_arrive_whole_or_in_parts() {
        let (state, dir) = state();
        let whole = state
            .stage_part("main", None, false, None, b"at once")
            .unwrap();
        assert_eq!(
            state.host.take_file(&whole.id).await.as_deref(),
            Some(&b"at once"[..])
        );

        let first = state
            .stage_part("main", None, true, None, b"one, ")
            .unwrap();
        // Nothing is there for a command until the last part.
        assert!(state.host.take_file(&first.id).await.is_none());
        let second = state
            .stage_part("main", Some(&first.id), true, None, b"two, ")
            .unwrap();
        assert_eq!(second.id, first.id);
        // Another window cannot add to it.
        assert!(
            state
                .stage_part("other", Some(&first.id), false, None, b"three")
                .is_err()
        );
        let last = state
            .stage_part("main", Some(&first.id), false, None, b"three")
            .unwrap();
        assert_eq!(last.id, first.id);
        assert_eq!(
            state.host.take_file(&first.id).await.as_deref(),
            Some(&b"one, two, three"[..])
        );
        // Once finished, the ID takes no more parts.
        assert!(
            state
                .stage_part("main", Some(&first.id), false, None, b"four")
                .is_err()
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn parts_come_as_raw_bytes_or_as_base64() {
        let raw = InvokeBody::Raw(b"raw part".to_vec());
        assert_eq!(part_of(&raw).unwrap().as_ref(), b"raw part");
        let encoded = InvokeBody::Json(serde_json::json!({ "base64": "YmFzZTY0IHBhcnQ=" }));
        assert_eq!(part_of(&encoded).unwrap().as_ref(), b"base64 part");
        let empty = InvokeBody::Json(serde_json::json!({ "base64": "" }));
        assert_eq!(part_of(&empty).unwrap().as_ref(), b"");
        assert!(
            part_of(&InvokeBody::Json(
                serde_json::json!({ "base64": "not base64!" })
            ))
            .is_err()
        );
        assert!(part_of(&InvokeBody::Json(serde_json::json!([1, 2, 3]))).is_err());
    }

    #[tokio::test]
    async fn a_shared_file_is_changed_in_place_before_it_is_staged() {
        let (state, dir) = state();
        let shares = dir.join("shares");
        std::fs::create_dir_all(&shares).unwrap();
        std::fs::write(shares.join("4f0c-film"), b"a film of a place").unwrap();
        let change = |start, length, bytes: Option<&str>| ShareChange {
            start,
            length,
            bytes: bytes.map(str::to_owned),
        };
        // "sea", then zeros.
        let changes = [change(2, 3, Some("c2Vh")), change(12, 5, None)];
        state.amend_share("4f0c-film", &changes).unwrap();
        // Nothing makes the file longer, and nothing else can be named.
        for refused in [
            change(16, 2, None),
            change(u64::MAX, 2, None),
            change(0, 2, Some("c2Vh")),
            change(0, 3, Some("?")),
        ] {
            assert!(state.amend_share("4f0c-film", &[refused]).is_err());
        }
        assert!(state.amend_share("../keys", &[]).is_err());
        let staged = state.stage_share("4f0c-film").unwrap();
        assert_eq!(
            state.host.take_file(&staged.id).await.as_deref(),
            Some(&b"a seam of a \0\0\0\0\0"[..])
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn the_copies_a_restart_keeps_are_named_for_the_next_start() {
        let (state, dir) = state();
        let shares = dir.join("shares");
        std::fs::create_dir_all(&shares).unwrap();
        std::fs::write(shares.join("4f0c-film"), b"a film").unwrap();
        std::fs::write(shares.join("4f0c-photo"), b"a photo").unwrap();
        let named = |ids: &[&str]| {
            let ids: Vec<_> = ids.iter().map(|id| (*id).to_owned()).collect();
            state.keep_shares(&ids).unwrap();
            std::fs::read_to_string(dir.join("shares-kept")).unwrap()
        };
        // Only copies the share target made, and only those still there.
        assert_eq!(
            named(&["4f0c-film", "../keys", "4f0c-sent", "4f0c-photo"]),
            "4f0c-film\n4f0c-photo"
        );
        assert_eq!(named(&[]), "");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_shared_file_is_staged_by_its_id_and_deleted_once_read() {
        let (state, dir) = state();
        let shares = dir.join("shares");
        std::fs::create_dir_all(&shares).unwrap();
        std::fs::write(shares.join("4f0c-shared"), b"a shared picture").unwrap();
        std::fs::write(dir.join("keys"), b"not shared").unwrap();
        // Only an ID of a copy the share target made names a file.
        for name in ["../keys", "", "a/b", "nothing-by-this-name"] {
            assert!(state.stage_share(name).is_err(), "{name:?}");
        }
        let staged = state.stage_share("4f0c-shared").unwrap();
        assert_eq!(
            state.host.take_file(&staged.id).await.as_deref(),
            Some(&b"a shared picture"[..])
        );
        assert!(!shares.join("4f0c-shared").exists(), "the copy stays");
        assert!(state.host.take_file(&staged.id).await.is_none());
        assert!(state.stage_share("4f0c-shared").is_err());
        // An app that takes no shares has none to stage.
        let none = HostState::new(
            Arc::new(process::Process::with_host(
                DirHost::new(&dir, "Dirac test"),
                dir.clone(),
            )),
            dir.join("downloads"),
            None,
        );
        assert!(none.stage_share("4f0c-shared").is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_reload_forgets_what_the_old_page_was_sending() {
        let (state, dir) = state();
        let started = state.stage_part("main", None, true, None, b"half").unwrap();
        let elsewhere = state
            .stage_part("second", None, true, None, b"half")
            .unwrap();
        state.drop_partial("main");
        assert!(
            state
                .stage_part("main", Some(&started.id), false, None, b"rest")
                .is_err()
        );
        // Other windows keep theirs.
        assert!(
            state
                .stage_part("second", Some(&elsewhere.id), false, None, b"rest")
                .is_ok()
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A file the page gives up on goes at once, whether it was still
    /// arriving or complete, with the window still open: between parts,
    /// right after the last part, and after a failed part. Another window's
    /// files, or another window's attempt at this one's, are left.
    #[tokio::test]
    async fn a_file_the_page_gives_up_on_is_dropped_at_once() {
        let (state, dir) = state();
        let backend = Backend::start(state.host.clone()).await.unwrap();
        let link = || Arc::new(link::Link::new());
        state.attach("main", backend.connect(Arc::new(|_| {})), link());
        state.attach("second", backend.connect(Arc::new(|_| {})), link());
        let held = |state: &HostState| {
            (
                state.partial.lock().unwrap().len(),
                state.staged.lock().unwrap().len(),
            )
        };

        // Between parts.
        let between = state
            .stage_part("main", None, true, Some(10), b"half ")
            .unwrap();
        state
            .stage_part("main", Some(&between.id), true, None, b"more")
            .unwrap();
        state.discard("second", &between.id);
        assert_eq!(held(&state), (1, 0), "another window dropped it");
        state.discard("main", &between.id);
        assert_eq!(held(&state), (0, 0));
        assert!(
            state
                .stage_part("main", Some(&between.id), false, None, b"rest")
                .is_err(),
            "a dropped file takes more parts"
        );
        assert!(state.host.take_file(&between.id).await.is_none());

        // Right after the last part.
        let first = state
            .stage_part("main", None, true, Some(10), b"whole")
            .unwrap();
        state
            .stage_part("main", Some(&first.id), false, None, b" file")
            .unwrap();
        assert_eq!(held(&state), (0, 1));
        state.discard("second", &first.id);
        assert_eq!(held(&state), (0, 1), "another window dropped it");
        state.discard("main", &first.id);
        assert_eq!(held(&state), (0, 0));
        assert!(state.host.take_file(&first.id).await.is_none());

        // A failed part (the page gave up after it) and a file in one part.
        let failed = state
            .stage_part("main", None, true, Some(8), b"part")
            .unwrap();
        let whole = state.stage_part("main", None, false, None, b"x").unwrap();
        state.discard("main", &failed.id);
        state.discard("main", &whole.id);
        assert_eq!(held(&state), (0, 0));
        assert!(state.host.take_file(&whole.id).await.is_none());

        // One a command took, and one never staged, are nothing to drop.
        let taken = state.stage_part("main", None, false, None, b"y").unwrap();
        assert!(state.host.take_file(&taken.id).await.is_some());
        state.discard("main", &taken.id);
        state.discard("main", "native-nothing");

        // The other window keeps what it staged.
        let theirs = state.stage_part("second", None, false, None, b"z").unwrap();
        state.discard("main", &theirs.id);
        assert_eq!(
            state.host.take_file(&theirs.id).await.as_deref(),
            Some(&b"z"[..])
        );
        state.disconnect("main");
        state.disconnect("second");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A file whose size the page gives is held in one allocation of that
    /// size, with no room to spare; a wrong size still gives the whole file,
    /// held without spare room, and a size that cannot be set aside fails
    /// before anything is held.
    #[tokio::test]
    async fn a_file_of_known_size_is_held_without_room_to_spare() {
        let (state, dir) = state();
        let first = state
            .stage_part("main", None, true, Some(12), b"abcd")
            .unwrap();
        let capacity = |state: &HostState, id: &str| {
            state
                .partial
                .lock()
                .unwrap()
                .get(id)
                .map(|p| p.data.capacity())
        };
        assert_eq!(capacity(&state, &first.id), Some(12));
        state
            .stage_part("main", Some(&first.id), true, None, b"efgh")
            .unwrap();
        assert_eq!(capacity(&state, &first.id), Some(12), "it grew");
        state
            .stage_part("main", Some(&first.id), false, None, b"ijkl")
            .unwrap();
        match state.host.take_file(&first.id).await {
            Some(data) => {
                assert_eq!(data, b"abcdefghijkl");
                assert_eq!(data.capacity(), 12);
            }
            None => panic!("the file is not there"),
        }

        for size in [Some(100), Some(2), None] {
            let wrong = state.stage_part("main", None, true, size, b"abcd").unwrap();
            state
                .stage_part("main", Some(&wrong.id), false, None, b"efgh")
                .unwrap();
            let data = state.host.take_file(&wrong.id).await.unwrap();
            assert_eq!(data, b"abcdefgh", "{size:?}");
            assert_eq!(data.capacity(), data.len(), "{size:?}");
        }

        assert!(
            state
                .stage_part("main", None, true, Some(u64::MAX), b"abcd")
                .is_err()
        );
        assert!(state.partial.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The staging folder of builds that staged on disk goes at startup,
    /// with what it holds; downloads, shared files' copies and anything
    /// else in the cache stay.
    #[test]
    fn files_an_earlier_version_staged_on_disk_are_removed() {
        let cache = test_dir();
        let staging = cache.join("staging");
        std::fs::create_dir_all(staging.join("nested")).unwrap();
        std::fs::write(staging.join("native-left"), b"private bytes").unwrap();
        std::fs::write(staging.join("nested").join("more"), b"more").unwrap();
        for kept in ["downloads", "shares"] {
            std::fs::create_dir_all(cache.join(kept)).unwrap();
            std::fs::write(cache.join(kept).join("file"), kept).unwrap();
        }
        std::fs::write(cache.join("staging-not"), b"other").unwrap();

        remove_legacy_staging(&cache);
        assert!(!staging.exists(), "the staged files stay");
        for kept in ["downloads", "shares"] {
            assert_eq!(
                std::fs::read(cache.join(kept).join("file")).unwrap(),
                kept.as_bytes()
            );
        }
        assert!(cache.join("staging-not").exists());
        // Nothing to remove is no failure.
        remove_legacy_staging(&cache);
        remove_legacy_staging(&cache.join("no-such-cache"));
        let _ = std::fs::remove_dir_all(cache);
    }

    #[tokio::test]
    async fn messages_from_a_page_that_reloaded_go_nowhere() {
        let (state, dir) = state();
        let backend = Backend::start(state.host.clone()).await.unwrap();
        let link = || Arc::new(link::Link::new());
        let first = state.attach("main", backend.connect(Arc::new(|_| {})), link());
        assert!(state.connection("main", first.connection).is_ok());
        assert!(state.link("main", first.connection, &first.key).is_some());
        let second = state.attach("main", backend.connect(Arc::new(|_| {})), link());
        assert_ne!(first.connection, second.connection);
        assert_ne!(first.key, second.key);
        assert!(
            state
                .attach_at(
                    "main",
                    backend.connect(Arc::new(|_| {})),
                    link(),
                    first.connection
                )
                .is_err()
        );
        assert!(state.connection("main", first.connection).is_err());
        assert!(state.link("main", first.connection, &first.key).is_none());
        assert!(state.connection("main", second.connection).is_ok());
        // Only the page that connected knows the key its messages are taken with.
        assert!(state.link("main", second.connection, &first.key).is_none());
        assert!(state.link("main", second.connection, &second.key).is_some());
        assert!(state.connection("other", second.connection).is_err());
        state.disconnect("main");
        assert!(state.connection("main", second.connection).is_err());
        assert!(state.link("main", second.connection, &second.key).is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn replacing_or_disconnecting_wakes_a_waiting_take() {
        let (state, dir) = state();
        let backend = Backend::start(state.host.clone()).await.unwrap();
        let screen = Arc::new(link::Screen::new());

        let first_link = Arc::new(link::Link::new());
        state.attach(
            "main",
            backend.connect(Arc::new(|_| {})),
            first_link.clone(),
        );
        let waiting_first = tokio::spawn({
            let link = first_link.clone();
            let screen = screen.clone();
            async move { link.take(0, link::WAIT, || false, &screen).await }
        });
        tokio::task::yield_now().await;

        let second_link = Arc::new(link::Link::new());
        state.attach(
            "main",
            backend.connect(Arc::new(|_| {})),
            second_link.clone(),
        );
        let first_outcome =
            tokio::time::timeout(std::time::Duration::from_millis(200), waiting_first)
                .await
                .expect("replacing the connection did not wake the old waiting take")
                .unwrap();
        assert_eq!(first_outcome, link::Taken::Closed);

        let waiting_second = tokio::spawn({
            let link = second_link.clone();
            let screen = screen.clone();
            async move { link.take(0, link::WAIT, || true, &screen).await }
        });
        tokio::task::yield_now().await;

        state.disconnect("main");
        let second_outcome =
            tokio::time::timeout(std::time::Duration::from_millis(200), waiting_second)
                .await
                .expect("disconnecting did not wake the held waiting take")
                .unwrap();
        assert_eq!(second_outcome, link::Taken::Closed);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn only_get_requests_may_take_messages() {
        assert!(take_method_allowed(&tauri::http::Method::GET));
        assert!(!take_method_allowed(&tauri::http::Method::HEAD));
        assert!(!take_method_allowed(&tauri::http::Method::POST));
        assert!(!take_method_allowed(&tauri::http::Method::OPTIONS));
    }

    #[tokio::test]
    async fn only_the_account_whose_developer_tools_are_shown_has_its_token_copied() {
        let (state, dir) = state();
        let backend = Backend::start(state.host.clone()).await.unwrap();
        let alice = "@alice:example.org";
        let bob = "@bob:example.org";
        // Nothing before the window connects, nor before it shows the page.
        assert!(
            state
                .show_developer_tools("main", Some(alice.into()))
                .is_err()
        );
        state.attach(
            "main",
            backend.connect(Arc::new(|_| {})),
            Arc::new(link::Link::new()),
        );
        assert!(state.may_copy_access_token("main", alice).is_err());
        // The page shows Alice's Developer Tools with the switch on.
        state
            .show_developer_tools("main", Some(alice.into()))
            .unwrap();
        assert!(state.may_copy_access_token("main", alice).is_ok());
        // Another account, or another window, gets nothing.
        assert!(state.may_copy_access_token("main", bob).is_err());
        assert!(state.may_copy_access_token("other", alice).is_err());
        state.attach(
            "other",
            backend.connect(Arc::new(|_| {})),
            Arc::new(link::Link::new()),
        );
        assert!(state.may_copy_access_token("other", alice).is_err());
        // The page closes, or the switch turns off.
        state.show_developer_tools("main", None).unwrap();
        assert!(state.may_copy_access_token("main", alice).is_err());
        // A reload forgets it: the new page has to show it again.
        state
            .show_developer_tools("main", Some(alice.into()))
            .unwrap();
        state.attach(
            "main",
            backend.connect(Arc::new(|_| {})),
            Arc::new(link::Link::new()),
        );
        assert!(state.may_copy_access_token("main", alice).is_err());
        state
            .show_developer_tools("main", Some(alice.into()))
            .unwrap();
        state.disconnect("main");
        assert!(state.may_copy_access_token("main", alice).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}
