//! The desktop app in browser tabs: the app's own backend, with its
//! accounts, served to the browser of the person at this computer
//! (`dirac_host_server::tabs`), beside the app's window.
//!
//! Nothing listens until Open in Browser is used. That starts a listener on
//! loopback alone (127.0.0.1 and ::1), on a port the system picks the first
//! time and that is kept, so that tabs find the app again after it quits
//! and starts, or is updated; from then on the listener starts with the
//! app, until it is turned off, which signs every browser out. What it
//! keeps is in `browser/` in the app's data: the port, and the browsers'
//! sessions as hashes. A start of the app without that folder costs one
//! look for it.

use std::{
    collections::HashSet,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use dirac_host_server::{Server, serve_tabs, web::Assets};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::HostState;

/// The event the app's pages hear when the tabs' state changes.
pub const CHANGED_EVENT: &str = "browser-tabs-changed";

/// How often a start tries again for the kept port while another program
/// holds it: often at first, then now and then for as long as the app runs.
const RETRY_SOON: Duration = Duration::from_secs(5);
const RETRIES_SOON: u32 = 12;
const RETRY_LATER: Duration = Duration::from_secs(30);

/// The browser tabs' state, for Settings.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTabsStatus {
    /// Open in Browser was used and the tabs were not turned off since: the
    /// listener starts with the app.
    pub enabled: bool,
    /// The kept port.
    pub port: Option<u16>,
    pub listening: bool,
    /// Why it does not listen while it should.
    pub problem: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Saved {
    port: u16,
}

struct Running {
    server: Arc<Server>,
    stop: tokio::sync::watch::Sender<bool>,
    port: u16,
}

pub(crate) struct Browser {
    dir: PathBuf,
    running: tokio::sync::Mutex<Option<Running>>,
    status: Mutex<BrowserTabsStatus>,
    retry: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

impl Browser {
    pub(crate) fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            running: tokio::sync::Mutex::new(None),
            status: Mutex::new(BrowserTabsStatus::default()),
            retry: Mutex::new(None),
        }
    }

    fn saved_file(&self) -> PathBuf {
        self.dir.join("browser.json")
    }

    fn saved(&self) -> Option<Saved> {
        let text = std::fs::read_to_string(self.saved_file()).ok()?;
        serde_json::from_str(&text).ok()
    }

    fn save(&self, port: u16) -> Result<(), String> {
        let text = serde_json::to_string(&Saved { port }).unwrap_or_default();
        dirac_host_server::auth::write_private(&self.saved_file(), &text, false)
            .map_err(|e| format!("could not keep the browser tabs' port: {e}"))
    }
}

/// The app's web client, as its window loads it, for the tabs: only files
/// that are part of it (Tauri's own lookup answers any other path with the
/// app's page).
fn assets<R: Runtime>(app: &AppHandle<R>) -> Assets {
    let resolver = app.asset_resolver();
    let known: HashSet<String> = resolver
        .iter()
        .map(|(key, _)| key.trim_start_matches('/').to_owned())
        .collect();
    Arc::new(move |path: &str| {
        // Without bundled assets (a development build), the lookup reads
        // the built web client's folder and has no such stand-in.
        if !known.is_empty() && !known.contains(path) {
            return None;
        }
        resolver.get(path.to_owned()).map(|asset| asset.bytes)
    })
}

fn set_status<R: Runtime>(app: &AppHandle<R>, change: impl FnOnce(&mut BrowserTabsStatus)) {
    let browser = app.state::<Browser>();
    let status = {
        let mut status = browser.status.lock().unwrap();
        change(&mut status);
        status.clone()
    };
    let _ = app.emit(CHANGED_EVENT, status);
}

/// The tabs' state now.
pub fn status<R: Runtime>(app: &AppHandle<R>) -> BrowserTabsStatus {
    let browser = app.state::<Browser>();
    let mut status = browser.status.lock().unwrap().clone();
    if !status.enabled
        && let Some(saved) = browser.saved()
    {
        status.enabled = true;
        status.port = Some(saved.port);
    }
    status
}

/// Listens on `port` of 127.0.0.1 (0: one the system picks) and the same
/// port of ::1, if this machine has it.
async fn listen<R: Runtime>(app: &AppHandle<R>, dir: &Path, port: u16) -> std::io::Result<Running> {
    let v4 = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let port = v4.local_addr()?.port();
    let v6 = match tokio::net::TcpListener::bind(("::1", port)).await {
        Ok(listener) => Some(listener),
        Err(error) => {
            tracing::info!(%error, port, "the browser tabs listen on 127.0.0.1 alone");
            None
        }
    };
    let state = app.state::<HostState>();
    let backend = state
        .backend()
        .await
        .map_err(|e| std::io::Error::other(format!("the backend did not start: {e}")))?;
    let server = Server::for_tabs(backend, state.host.clone(), dir, port, assets(app))
        .map_err(std::io::Error::other)?;
    let (stop, stopped) = tokio::sync::watch::channel(false);
    for listener in std::iter::once(v4).chain(v6) {
        let mut stopped = stopped.clone();
        let server = server.clone();
        tauri::async_runtime::spawn(async move {
            let until = async move {
                let _ = stopped.wait_for(|stop| *stop).await;
            };
            if let Err(error) = serve_tabs(server, listener, until).await {
                tracing::error!(%error, "the browser tabs' listener stopped");
            }
        });
    }
    tracing::info!(port, "the browser tabs are listening on loopback");
    Ok(Running { server, stop, port })
}

/// Starts the listener if it is not running: on the kept port, or the
/// first time on one the system picks, which is kept. With `move_if_taken`,
/// a kept port another program holds is given up for a new one.
async fn start<R: Runtime>(app: &AppHandle<R>, move_if_taken: bool) -> Result<Arc<Server>, String> {
    let browser = app.state::<Browser>();
    let mut running = browser.running.lock().await;
    if let Some(running) = &*running {
        return Ok(running.server.clone());
    }
    let kept = browser.saved().map(|saved| saved.port);
    let listened = match listen(app, &browser.dir, kept.unwrap_or(0)).await {
        Err(error) if error.kind() == ErrorKind::AddrInUse && move_if_taken => {
            tracing::warn!(
                port = kept,
                "another program holds the browser tabs' port: moving"
            );
            listen(app, &browser.dir, 0).await
        }
        other => other,
    };
    let started = match listened {
        Ok(started) => started,
        Err(error) => {
            let problem = match (error.kind(), kept) {
                (ErrorKind::AddrInUse, Some(port)) => format!(
                    "Another program is using port {port}. Dirac keeps trying; Open in Browser moves to a free port."
                ),
                _ => format!("Dirac could not listen for browser tabs: {error}"),
            };
            set_status(app, |status| {
                status.enabled = kept.is_some();
                status.port = kept;
                status.listening = false;
                status.problem = Some(problem.clone());
            });
            return Err(problem);
        }
    };
    browser.save(started.port)?;
    let port = started.port;
    let server = started.server.clone();
    *running = Some(started);
    drop(running);
    set_status(app, |status| {
        *status = BrowserTabsStatus {
            enabled: true,
            port: Some(port),
            listening: true,
            problem: None,
        };
    });
    Ok(server)
}

/// At the app's start: listens again if the tabs were used and not turned
/// off. One look for a file otherwise.
pub(crate) fn resume<R: Runtime>(app: &AppHandle<R>) {
    let browser = app.state::<Browser>();
    if !browser.saved_file().exists() {
        return;
    }
    let handle = app.clone();
    let task = tauri::async_runtime::spawn(async move {
        let mut tries = 0u32;
        while start(&handle, false).await.is_err() {
            tries += 1;
            tokio::time::sleep(if tries < RETRIES_SOON {
                RETRY_SOON
            } else {
                RETRY_LATER
            })
            .await;
            if !handle.state::<Browser>().saved_file().exists() {
                break;
            }
        }
    });
    *browser.retry.lock().unwrap() = Some(task);
}

/// Open in Browser: listens if it does not yet, and opens the default
/// browser on an address with a one-time token, which lets that browser in.
pub async fn open<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let server = start(app, true).await?;
    if let Some(task) = app.state::<Browser>().retry.lock().unwrap().take() {
        task.abort();
    }
    let tabs = server
        .tabs()
        .ok_or_else(|| "not the app's tabs".to_owned())?;
    let address = tabs.opening_address(&tabs.mint());
    // The desktop suite has no browser to open: a debug build writes the
    // address where the suite reads it, instead.
    #[cfg(debug_assertions)]
    if let Some(file) = std::env::var_os("DIRAC_TEST_OPENED_URLS") {
        use std::io::Write;
        return std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(file)
            .and_then(|mut file| writeln!(file, "{address}"))
            .map_err(|e| format!("could not note the address: {e}"));
    }
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(address, None::<&str>)
        .map_err(|e| format!("could not open the browser: {e}"))
}

/// Turns the browser tabs on (listening, without opening a browser) or off:
/// off stops listening and forgets every browser's session, so that each
/// must be let in again by Open in Browser.
pub async fn set_enabled<R: Runtime>(app: &AppHandle<R>, enabled: bool) -> Result<(), String> {
    if enabled {
        return start(app, true).await.map(|_| ());
    }
    let browser = app.state::<Browser>();
    if let Some(task) = browser.retry.lock().unwrap().take() {
        task.abort();
    }
    let mut running = browser.running.lock().await;
    if let Some(running) = running.take() {
        running.server.auth.sign_out_all();
        running.stop.send_replace(true);
    }
    match std::fs::remove_dir_all(&browser.dir) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(format!("could not forget the browsers: {error}")),
    }
    drop(running);
    set_status(app, |status| *status = BrowserTabsStatus::default());
    tracing::info!("the browser tabs were turned off");
    Ok(())
}
