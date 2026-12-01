//! The Dirac backend in the desktop and mobile apps: a Tauri plugin that
//! runs [`dirac_core::Backend`] in the app's own process.
//!
//! The UI talks to it through three commands and one channel per window:
//!
//! - `connect` attaches the window. Everything the backend has for it
//!   arrives in batches on the channel the window passes along. A window
//!   that reloads connects again, which closes what it had open before.
//!   The answer is the connection's number, which `send` names.
//! - `send` takes the window's protocol messages, in order. Messages a page
//!   sent before it reloaded are refused rather than handed to the page that
//!   replaced it.
//! - `stage` hands the backend a file for a command to name. Its bytes come
//!   as the raw body of one call or of several in a row, so that a large file
//!   never has to be read into the page whole.
//!
//! Media loads by URL from the `dirac-media` scheme ([`media`]), which the
//! backend answers from the account's media cache or its homeserver.
//!
//! Files are saved to disk by `download`, `save` and `cancel_save`
//! ([`save`]): the page names what to save, never where.

mod media;
mod save;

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
    Manager, RunEvent, Runtime, State, WindowEvent,
    ipc::{Channel, InvokeBody, Request},
    plugin::{Builder, TauriPlugin},
};
use tokio::sync::{OnceCell, mpsc};

/// The plugin's name: commands are `plugin:dirac-host-tauri|<command>`.
pub const NAME: &str = "dirac-host-tauri";

/// The URI scheme media loads from.
pub const MEDIA_SCHEME: &str = "dirac-media";

/// How many messages at most go to a window in one channel message.
const BATCH: usize = 512;

/// The header naming the file a `stage` call adds to.
const STAGE_ID: &str = "dirac-stage-id";
/// The header that says more of the file follows.
const STAGE_MORE: &str = "dirac-stage-more";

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
}

/// A window's connection, with the number `connect` gave it.
struct Attached {
    number: u64,
    connection: Arc<Connection>,
}

/// A file a window is still sending in parts.
struct Partial {
    /// The webview it comes from; a reload drops what it had not finished.
    label: String,
    data: Vec<u8>,
}

struct HostState {
    host: Arc<DirHost>,
    backend: OnceCell<Backend>,
    /// The connection of each window, by the label of its webview.
    connections: Mutex<HashMap<String, Attached>>,
    next_connection: AtomicU64,
    next_file: AtomicU64,
    /// Files that are still arriving, by the ID they will have.
    partial: Mutex<HashMap<String, Partial>>,
    media: media::Cache,
    saves: save::Saves,
}

impl HostState {
    /// The backend, started on first use. A start that failed is tried
    /// again by the next caller.
    async fn backend(&self) -> Result<Backend, String> {
        self.backend
            .get_or_try_init(|| async {
                Backend::start(self.host.clone())
                    .await
                    .map_err(|error| error.message)
            })
            .await
            .cloned()
    }

    /// The window's connection, if it is still the one numbered `number`.
    fn connection(&self, label: &str, number: u64) -> Result<Arc<Connection>, String> {
        match self.connections.lock().unwrap().get(label) {
            Some(attached) if attached.number == number => Ok(attached.connection.clone()),
            Some(_) => Err("the page that sent this has been replaced".to_owned()),
            None => Err("this window has not connected".to_owned()),
        }
    }

    /// Attaches a window's new connection and closes the one before.
    fn attach(&self, label: &str, connection: Arc<Connection>) -> u64 {
        let number = self.next_connection.fetch_add(1, Ordering::Relaxed);
        let old = self
            .connections
            .lock()
            .unwrap()
            .insert(label.to_owned(), Attached { number, connection });
        self.drop_partial(label);
        self.saves.drop_window(label);
        // The window reloaded: what the old page had open goes.
        if let Some(old) = old {
            old.connection.close();
        }
        number
    }

    fn disconnect(&self, label: &str) {
        let old = self.connections.lock().unwrap().remove(label);
        self.drop_partial(label);
        self.saves.drop_window(label);
        if let Some(old) = old {
            old.connection.close();
        }
    }

    /// Forgets the files a window had not finished sending.
    fn drop_partial(&self, label: &str) {
        self.partial
            .lock()
            .unwrap()
            .retain(|_, partial| partial.label != label);
    }

    /// Takes in one part of a file: the first when `id` is absent, the last
    /// unless `more`. A finished file goes to the host.
    fn stage_part(
        &self,
        label: &str,
        id: Option<&str>,
        more: bool,
        part: &[u8],
    ) -> Result<FileRef, String> {
        let (id, data) = match id {
            None => (self.file_id(), part.to_vec()),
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
            tracing::debug!(%id, size = data.len(), "staged a file");
            self.host.put_file(id.clone(), data);
        }
        Ok(FileRef { id })
    }

    fn new(host: DirHost, downloads: PathBuf) -> Self {
        Self {
            host: Arc::new(host),
            backend: OnceCell::new(),
            connections: Mutex::new(HashMap::new()),
            next_connection: AtomicU64::new(1),
            next_file: AtomicU64::new(1),
            partial: Mutex::new(HashMap::new()),
            media: media::Cache::default(),
            saves: save::Saves::new(downloads),
        }
    }

    fn file_id(&self) -> String {
        format!("native-{}", self.next_file.fetch_add(1, Ordering::Relaxed))
    }
}

/// Attaches the calling window. Messages for it arrive on `channel`, in
/// batches, in the order the backend sent them. Answers with the number
/// `send` names the connection by.
#[tauri::command]
async fn connect<R: Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, HostState>,
    channel: Channel<Vec<Down>>,
) -> Result<u64, String> {
    let backend = state.backend().await?;
    let (tx, mut rx) = mpsc::unbounded_channel::<Down>();
    let conn = backend.connect(Arc::new(move |down| {
        // The receiver is gone once the window is; nothing to tell anyone.
        let _ = tx.send(down);
    }));
    // A message the backend sends while a batch is on its way waits for the
    // next one; whatever piled up meanwhile goes out together.
    tauri::async_runtime::spawn(async move {
        while let Some(first) = rx.recv().await {
            let mut batch = vec![first];
            while batch.len() < BATCH {
                match rx.try_recv() {
                    Ok(down) => batch.push(down),
                    Err(_) => break,
                }
            }
            if channel.send(batch).is_err() {
                break;
            }
        }
    });
    Ok(state.attach(webview.label(), conn))
}

/// Takes in protocol messages from the calling window, in order, if they
/// come from the page that holds `connection`.
#[tauri::command]
async fn send<R: Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, HostState>,
    connection: u64,
    messages: Vec<Up>,
) -> Result<(), String> {
    let backend = state.backend().await?;
    let conn = state.connection(webview.label(), connection)?;
    for up in messages {
        backend.handle(&conn, up);
    }
    Ok(())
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
        &data,
    )
}

/// Downloads the attachment at `src`, a `dirac-media` address, for `save`,
/// under the ID `id` the page chose. Progress arrives on `progress`. Answers
/// when the file is complete, with its size and, for pictures, sound and
/// video, its media type.
#[tauri::command]
async fn download<R: Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, HostState>,
    id: String,
    src: String,
    progress: Channel<save::Progress>,
) -> Result<save::Downloaded, String> {
    let backend = state.backend().await?;
    state
        .saves
        .download(&backend, &state.media, webview.label(), &id, &src, |p| {
            let _ = progress.send(p);
        })
        .await
}

/// Saves the download `id`, or, when `staged` is given, the file the page
/// staged under that ID, as `name`: where the user picks in the Save dialog,
/// or with `destination: "downloads"` in the download folder where the
/// platform allows. Answers `"saved"`, or `"dismissed"` when the user closed
/// the dialog.
#[tauri::command]
async fn save<R: Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, HostState>,
    id: Option<String>,
    staged: Option<String>,
    name: String,
    destination: save::Destination,
) -> Result<save::Saved, String> {
    let content = match (id, staged) {
        (Some(id), None) => state.saves.take_download(webview.label(), &id)?,
        (None, Some(staged)) => save::Content::Bytes(
            dirac_core::host::Host::take_file(state.host.as_ref(), &staged)
                .await
                .ok_or_else(|| format!("no file {staged} was staged"))?,
        ),
        _ => return Err("name either a download or a staged file".to_owned()),
    };
    save::save(&webview, content, &name, destination).await
}

/// Stops the download `id`, or drops it if it waits to be saved.
#[tauri::command]
fn cancel_save<R: Runtime>(webview: tauri::Webview<R>, state: State<'_, HostState>, id: String) {
    state.saves.cancel(webview.label(), &id);
}

fn default_device_name() -> String {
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

/// The plugin. The backend starts with the app and runs until it exits.
pub fn init<R: Runtime>(options: Options) -> TauriPlugin<R> {
    Builder::new(NAME)
        .invoke_handler(tauri::generate_handler![
            connect,
            send,
            stage,
            download,
            save,
            cancel_save
        ])
        .register_asynchronous_uri_scheme_protocol(MEDIA_SCHEME, |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let work = async move {
                let state = app.state::<HostState>();
                match state.backend().await {
                    Ok(backend) => media::respond(&backend, &state.media, &request).await,
                    Err(error) => media::failure(503, &error),
                }
            };
            tauri::async_runtime::spawn(async move {
                responder.respond(media::in_time(work, media::ANSWER_WITHIN).await);
            });
        })
        .setup(move |app, _api| {
            let root = match options.data_dir.clone() {
                Some(dir) => dir,
                None => app.path().app_data_dir()?.join("backend"),
            };
            std::fs::create_dir_all(&root)?;
            tracing::info!(root = %root.display(), "the backend keeps its data here");
            let device_name = options
                .device_name
                .clone()
                .unwrap_or_else(default_device_name);
            // Single sign-on opens the system's browser, which comes back
            // to the backend on a loopback address.
            let opener = app.clone();
            let host = DirHost::new(root, device_name)
                .with_proxy(options.proxy.clone())
                .with_opener(Arc::new(move |url: &str| {
                    use tauri_plugin_opener::OpenerExt;
                    opener
                        .opener()
                        .open_url(url, None::<&str>)
                        .map_err(|error| error.to_string())
                }));
            // Downloads wait in the cache until they are saved.
            let downloads = app.path().app_cache_dir()?.join("downloads");
            let state = HostState::new(host, downloads);
            state.saves.clean();
            app.manage(state);
            // Accounts start syncing with the app, before any window asks.
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = handle.state::<HostState>().backend().await {
                    tracing::error!(%error, "the backend did not start");
                }
            });
            Ok(())
        })
        .on_event(|app, event| match event {
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::Destroyed,
                ..
            } => {
                app.state::<HostState>().disconnect(label);
            }
            RunEvent::Exit => {
                let state = app.state::<HostState>();
                if let Some(backend) = state.backend.get().cloned() {
                    // The stores survive a hard stop; this only lets the
                    // syncs end their requests cleanly.
                    tauri::async_runtime::block_on(async {
                        let _ = tokio::time::timeout(
                            std::time::Duration::from_secs(2),
                            backend.shutdown(),
                        )
                        .await;
                    });
                }
            }
            _ => {}
        })
        .build()
}

#[cfg(test)]
mod tests {
    use dirac_core::host::Host;

    use super::*;

    fn state() -> (HostState, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "dirac-host-tauri-{}",
            dirac_core::util::random_id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        (
            HostState::new(DirHost::new(&dir, "Dirac test"), dir.join("downloads")),
            dir,
        )
    }

    #[tokio::test]
    async fn files_arrive_whole_or_in_parts() {
        let (state, dir) = state();
        let whole = state.stage_part("main", None, false, b"at once").unwrap();
        assert_eq!(
            state.host.take_file(&whole.id).await.as_deref(),
            Some(&b"at once"[..])
        );

        let first = state.stage_part("main", None, true, b"one, ").unwrap();
        // Nothing is there for a command until the last part.
        assert!(state.host.take_file(&first.id).await.is_none());
        let second = state
            .stage_part("main", Some(&first.id), true, b"two, ")
            .unwrap();
        assert_eq!(second.id, first.id);
        // Another window cannot add to it.
        assert!(
            state
                .stage_part("other", Some(&first.id), false, b"three")
                .is_err()
        );
        let last = state
            .stage_part("main", Some(&first.id), false, b"three")
            .unwrap();
        assert_eq!(last.id, first.id);
        assert_eq!(
            state.host.take_file(&first.id).await.as_deref(),
            Some(&b"one, two, three"[..])
        );
        // Once finished, the ID takes no more parts.
        assert!(
            state
                .stage_part("main", Some(&first.id), false, b"four")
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
    async fn a_reload_forgets_what_the_old_page_was_sending() {
        let (state, dir) = state();
        let started = state.stage_part("main", None, true, b"half").unwrap();
        let elsewhere = state.stage_part("second", None, true, b"half").unwrap();
        state.drop_partial("main");
        assert!(
            state
                .stage_part("main", Some(&started.id), false, b"rest")
                .is_err()
        );
        // Other windows keep theirs.
        assert!(
            state
                .stage_part("second", Some(&elsewhere.id), false, b"rest")
                .is_ok()
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn messages_from_a_page_that_reloaded_go_nowhere() {
        let (state, dir) = state();
        let backend = Backend::start(state.host.clone()).await.unwrap();
        let first = state.attach("main", backend.connect(Arc::new(|_| {})));
        assert!(state.connection("main", first).is_ok());
        let second = state.attach("main", backend.connect(Arc::new(|_| {})));
        assert_ne!(first, second);
        assert!(state.connection("main", first).is_err());
        assert!(state.connection("main", second).is_ok());
        assert!(state.connection("other", second).is_err());
        state.disconnect("main");
        assert!(state.connection("main", second).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}
