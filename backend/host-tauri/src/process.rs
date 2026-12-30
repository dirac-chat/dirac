//! The process's one backend.
//!
//! The backend belongs to the process, not to Tauri: on Android the process
//! may be started for a push without any window, and an activity opened
//! later must find that same backend rather than start a second one on the
//! same stores. There are two ways in, and whichever comes first makes it:
//! the plugin's setup (every desktop start, and an Android start through the
//! activity) and the headless start Kotlin asks for (`android.rs`). One
//! folder, one lock on it, one [`Backend`].

use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use dirac_core::{
    Backend,
    host::{
        Host as _,
        native::{DirHost, Opener},
    },
};
use tokio::sync::OnceCell;

use dirac_core::{page_journal::PageJournal, page_storage::PageStorage};

use crate::store_key::{Encryption, SecretStore};
#[cfg(desktop)]
use dirac_core::prefetch::thumbnail::start::Worker;

/// The backend of this process, once either way in has made it.
static PROCESS: Mutex<Option<Arc<Process>>> = Mutex::new(None);

/// The backend of this process, if it has been set up.
pub(crate) fn current() -> Option<Arc<Process>> {
    PROCESS.lock().unwrap().clone()
}

/// The backend of this process: the one already set up, or the one `make`
/// sets up now. Tells which of the two it is.
pub(crate) fn get_or_make<E>(
    make: impl FnOnce() -> Result<Process, E>,
) -> Result<(Arc<Process>, bool), E> {
    let mut process = PROCESS.lock().unwrap();
    if let Some(process) = &*process {
        return Ok((process.clone(), false));
    }
    let made = Arc::new(make()?);
    *process = Some(made.clone());
    Ok((made, true))
}

/// The backend's folder in the app's data directory on Android
/// (`Context.getDataDir()`), where the app's own start puts it too: Tauri's
/// `app_data_dir` is that directory itself there, with nothing below it for
/// the app's identifier as on a desktop.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn android_root(data_dir: &Path) -> PathBuf {
    data_dir.join("backend")
}

/// Whether a push is done with, as the platform's push service hears it
/// (`PushDone.done`): true drops it from the queue of pushes to hand over,
/// false keeps it for the next batch. One line per outcome, as "N2 exports"
/// in the lane contract defines them.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn handled(outcome: &dirac_core::push::PushOutcome) -> bool {
    use dirac_core::push::PushOutcome;
    match outcome {
        // Shown, and the notifier acknowledged it.
        PushOutcome::Notified => true,
        // Read elsewhere, and the notifier acknowledged the clear.
        PushOutcome::Cleared => true,
        // Nothing is to be shown, for good.
        PushOutcome::Nothing => true,
        // No account here has the tag: nothing will ever handle it.
        PushOutcome::UnknownAccount => true,
        // Malformed (an event or room ID that is not one): no attempt can
        // ever handle it, and kept it would hold its account's later pushes.
        PushOutcome::Failed(error) if error.code == dirac_protocol::ErrorCode::BadRequest => true,
        // Not handled (also a timeout): handed over again, however often.
        PushOutcome::Failed(_) => false,
    }
}

/// The rooms of a catch-up as Kotlin names them: a line "count<TAB>room"
/// for each, nothing at all for every room. Lines that are not one are left
/// out.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn catch_up_rooms(lines: &str) -> dirac_core::push::CatchUpRooms {
    use dirac_core::push::CatchUpRooms;
    if lines.trim().is_empty() {
        return CatchUpRooms::Every;
    }
    let named: Vec<_> = lines
        .lines()
        .filter_map(|line| {
            let (count, room) = line.split_once('\t')?;
            Some((room.to_owned(), count.parse().ok()?))
        })
        .collect();
    if named.is_empty() {
        CatchUpRooms::Every
    } else {
        CatchUpRooms::Named(named)
    }
}

/// Whether a token change numbered `order` is newer than the last one that
/// took effect, `last`, which it then becomes.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn newer_token(last: &mut i64, order: i64) -> bool {
    if order <= *last {
        return false;
    }
    *last = order;
    true
}

/// Whether an activity of the app is on screen now, as its resume and pause
/// say (`DiracApplication` on Android).
#[cfg(target_os = "android")]
static ON_SCREEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(target_os = "android")]
pub(crate) fn on_screen() -> bool {
    ON_SCREEN.load(std::sync::atomic::Ordering::SeqCst)
}

/// An activity of the app came on screen, or none is any more: presence
/// follows at once, the accounts' sync at once or after a short grace. Set
/// before the process's backend is looked up, so that a backend being set up
/// meanwhile (`android.rs`) is either made with it or told it.
#[cfg(target_os = "android")]
pub(crate) fn set_on_screen(on: bool) {
    ON_SCREEN.store(on, std::sync::atomic::Ordering::SeqCst);
    if on {
        crate::link::screen().came_back();
    }
    match current() {
        Some(process) => {
            match process.started() {
                Some(backend) => backend.set_in_background(!on),
                None => dirac_core::set_in_background(!on),
            }
            if on {
                process.came_back();
            } else {
                process.went_away();
            }
            tauri::async_runtime::spawn(async move {
                let Some(notifier) = crate::notifier::get() else {
                    return;
                };
                // Android counts the app as in front a moment later than it
                // is, and for a moment more once it left or while something
                // lies over it (a permission prompt): until it agrees, or
                // the app moved again.
                while on_screen() == on && notifier.app_moved(on).await != on {
                    let pause = if on { 200 } else { 1_000 };
                    tokio::time::sleep(std::time::Duration::from_millis(pause)).await;
                }
            });
        }
        None => dirac_core::set_in_background(!on),
    }
}

/// The account whose call Android's foreground service keeps going, or none
/// once the service is gone (`CallSync` in the call plugin): it goes on
/// syncing while the app is off screen, whose own pause stays as it is.
#[cfg(target_os = "android")]
pub(crate) fn set_call(account: Option<&str>) {
    if let Some(process) = current()
        && let Some(backend) = process.started()
    {
        backend.set_call(account);
    }
}

/// The push platform Kotlin names (`DiracBackend.setPushToken`).
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn push_platform(name: &str) -> Option<dirac_protocol::push::PushPlatform> {
    serde_json::from_value(serde_json::Value::String(name.to_owned())).ok()
}

/// The backend and what it runs on.
pub(crate) struct Process {
    pub(crate) host: Arc<DirHost>,
    root: PathBuf,
    backend: OnceCell<Backend>,
    /// Why the backend must not start in this process, when it must not:
    /// what the page says instead of starting.
    unusable: Option<String>,
    /// Where the host's opener sends an address: the app's, once a Tauri
    /// app exists in the process. A headless backend has nothing to open
    /// one in.
    opener: Arc<Mutex<Option<Opener>>>,
    /// How long a start waits for another copy of the app to let go of the
    /// folder (`ENDING_COPY_PATIENCE`).
    lock_patience: std::time::Duration,
    /// Where the store key is kept, on a system that keeps one
    /// (`store_key`); None keeps the data as the folder's permissions and
    /// the system's sandbox protect it (Android).
    secrets: Option<Arc<dyn SecretStore>>,
    /// How the data is kept, once the start has found out.
    encryption: Mutex<Encryption>,
    /// Held while the start finds the key and encrypts what is in the
    /// clear: one conversion at a time.
    preparing: tokio::sync::Mutex<()>,
    /// What the page keeps between starts, kept with the data, where the
    /// data has a store key (`page_storage`).
    page_storage: OnceCell<Arc<PageStorage>>,
    /// What the page is sending (`page_journal`), beside its storage.
    page_journal: OnceCell<Arc<PageJournal>>,
    /// A desktop whose build does not encrypt here yet
    /// (`store_key::ENCRYPTS_HERE`), with no `secrets`.
    not_yet: bool,
    /// In-memory cache of recently served media bodies, shared across the
    /// process so background grace and OS memory-trim hooks can clear it.
    pub(crate) media: crate::media::Cache,
    /// Where the thumbnail worker is copied to and run from
    /// (`Options::thumbnail_worker_copy`).
    #[cfg(desktop)]
    thumbnail_worker_copy: Option<PathBuf>,
    #[cfg(any(target_os = "android", target_os = "ios", test))]
    pub(crate) background: Mutex<Background>,
}

/// How long the backend's start waits for another copy of the app to let go
/// of the data folder: a copy that is ending first lets a session renewal
/// under way be stored (`RENEWAL_PATIENCE`), then stops its syncs (2 s). A
/// copy that restarts (an update, the Restart command) starts its successor
/// just before it exits, and an app opened again while the one before is
/// still ending is not handed to it (the desktop's single instance).
pub(crate) const ENDING_COPY_PATIENCE: std::time::Duration =
    dirac_core::RENEWAL_PATIENCE.saturating_add(std::time::Duration::from_secs(10));

impl Process {
    /// The backend for the folder `root`, made ready for its data, not yet
    /// started. Only a folder that cannot be made stops it; one the backend
    /// cannot use leaves it unusable, which the page says.
    pub(crate) fn new(
        root: PathBuf,
        device_name: String,
        proxy: Option<String>,
        secrets: Option<Arc<dyn SecretStore>>,
    ) -> std::io::Result<Self> {
        let unusable = dirac_core::host::native::check_root(&root).err();
        crate::prepare_root(&root)?;
        tracing::info!(root = %root.display(), "the backend keeps its data here");
        let opener: Arc<Mutex<Option<Opener>>> = Arc::default();
        let mut host = DirHost::new(&root, device_name).with_proxy(proxy);
        // The desktop suite's accounts turn idle sooner than the apps'.
        if let Some(seconds) = std::env::var("DIRAC_TEST_IDLE_AFTER_SECS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
        {
            host = host.with_idle_after(std::time::Duration::from_secs(seconds));
        }
        let host = host.with_opener({
            let opener = opener.clone();
            Arc::new(move |url: &str| match opener.lock().unwrap().clone() {
                Some(open) => open(url),
                None => Err("there is no window to open it from".to_owned()),
            })
        });
        #[cfg(target_os = "ios")]
        let host = host.with_browser_closer(Arc::new(crate::ios::close_sheet));
        let mut process = Self::with_host(host, root);
        process.opener = opener;
        process.unusable = unusable;
        process.secrets = secrets;
        Ok(process)
    }

    /// Says the data is not encrypted on this system yet, where this build
    /// keeps no key there (`store_key::ENCRYPTS_HERE`).
    pub(crate) fn not_encrypted_yet(mut self) -> Self {
        self.not_yet = true;
        self
    }

    /// Runs the thumbnail worker from a copy in `folder`, where one is given.
    #[cfg(desktop)]
    pub(crate) fn copying_thumbnail_worker_to(mut self, folder: Option<PathBuf>) -> Self {
        self.thumbnail_worker_copy = folder;
        self
    }

    /// The backend on a host made elsewhere.
    pub(crate) fn with_host(host: DirHost, root: PathBuf) -> Self {
        let host = Arc::new(host);
        let media = crate::media::Cache::default();
        media.follow(&host);
        Self {
            host,
            root,
            backend: OnceCell::new(),
            unusable: None,
            opener: Arc::default(),
            lock_patience: ENDING_COPY_PATIENCE,
            secrets: None,
            encryption: Mutex::new(Encryption::Pending),
            preparing: tokio::sync::Mutex::new(()),
            page_storage: OnceCell::new(),
            page_journal: OnceCell::new(),
            not_yet: false,
            media,
            #[cfg(desktop)]
            thumbnail_worker_copy: None,
            #[cfg(any(target_os = "android", target_os = "ios", test))]
            background: Mutex::default(),
        }
    }

    /// The system is short of memory (Android's `onTrimMemory` at a level
    /// of real pressure, never merely the app being hidden, and iOS's memory
    /// warning): lets go of the kept media bodies and of the timelines no
    /// screen can be showing. Safe to call from any thread.
    #[cfg(any(target_os = "android", target_os = "ios"))]
    pub(crate) fn release_under_pressure(&self) {
        self.media.release_under_pressure();
        if let Some(backend) = self.backend.get().cloned() {
            tauri::async_runtime::spawn(async move {
                backend.release_under_pressure().await;
                crate::trim_allocator();
            });
        } else {
            crate::trim_allocator();
        }
    }

    /// How the data on this device is kept, as far as the start found out.
    pub(crate) fn encryption(&self) -> Encryption {
        match &self.secrets {
            None if self.not_yet => Encryption::NotYet,
            None => Encryption::NotOffered,
            Some(_) => self.encryption.lock().unwrap().clone(),
        }
    }

    /// Sets the data no key opens aside (`store_key::set_aside`), at the
    /// user's word, while the backend has not started on it. Answers the
    /// folder it went to.
    pub(crate) async fn set_aside_unreadable(&self) -> Result<PathBuf, String> {
        let Some(secrets) = self.secrets.clone() else {
            return Err("this app keeps no store key".to_owned());
        };
        if self.backend.get().is_some() {
            return Err("the backend runs on the data: nothing is set aside".to_owned());
        }
        let _preparing = self.preparing.lock().await;
        let host = self.host.clone();
        let patience = self.lock_patience;
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            host.take_root_lock(patience)?;
            crate::store_key::set_aside(&root, secrets.as_ref())
        })
        .await
        .map_err(|error| error.to_string())?
    }

    /// Finds the key the data is kept with, from the secret store, and
    /// encrypts what an earlier version kept in the clear, before the
    /// backend opens anything. Done once; a refusal is met again by the
    /// next start (Retry on the page).
    async fn prepare_store_key(&self) -> Result<(), String> {
        let Some(secrets) = self.secrets.clone() else {
            return Ok(());
        };
        let _preparing = self.preparing.lock().await;
        if self.host.store_key().is_some()
            || !matches!(*self.encryption.lock().unwrap(), Encryption::Pending)
        {
            return Ok(());
        }
        let root = self.root.clone();
        let prepared =
            tokio::task::spawn_blocking(move || crate::store_key::prepare(&root, secrets.as_ref()))
                .await
                .map_err(|error| format!("Dirac could not open its data: {error}"))?;
        match prepared {
            Ok((key, encryption)) => {
                if let Some(key) = key {
                    self.host.set_store_key(key)?;
                }
                *self.encryption.lock().unwrap() = encryption;
                Ok(())
            }
            Err(refusal) => Err(refusal.message()),
        }
    }

    /// The page's storage (`dirac_core::page_storage`), in the data folder
    /// and kept as the data is, once the start has found the data's key.
    /// None where the app keeps no store key: the page keeps its storage in
    /// the webview there (Android, in the app's sandbox). On iOS, where the
    /// system may empty the webview's, it is kept here without one.
    pub(crate) async fn page_storage(&self) -> Result<Option<Arc<PageStorage>>, String> {
        if self.secrets.is_none() && !cfg!(target_os = "ios") {
            return Ok(None);
        }
        if let Some(why) = &self.unusable {
            return Err(why.clone());
        }
        self.page_storage
            .get_or_try_init(|| async {
                let host = self.host.clone();
                let patience = self.lock_patience;
                tokio::task::spawn_blocking(move || host.take_root_lock(patience))
                    .await
                    .map_err(|error| format!("Dirac could not lock its data: {error}"))??;
                self.prepare_store_key().await?;
                let root = self.root.clone();
                let key = self.host.store_key().map(|key| key.sdk_stores());
                tokio::task::spawn_blocking(move || PageStorage::open(&root, key.as_deref()))
                    .await
                    .map_err(|error| format!("Dirac could not open its data: {error}"))?
                    .map(Arc::new)
            })
            .await
            .cloned()
            .map(Some)
    }

    /// What the page is sending (`dirac_core::page_journal`), kept where and
    /// as its storage is.
    pub(crate) async fn page_journal(&self) -> Result<Option<Arc<PageJournal>>, String> {
        // It locks the folder and finds the data's key.
        if self.page_storage().await?.is_none() {
            return Ok(None);
        }
        self.page_journal
            .get_or_try_init(|| async {
                let root = self.root.clone();
                let key = self.host.store_key().map(|key| key.sdk_stores());
                tokio::task::spawn_blocking(move || PageJournal::open(&root, key.as_deref()))
                    .await
                    .map_err(|error| format!("Dirac could not open its data: {error}"))?
                    .map(Arc::new)
            })
            .await
            .cloned()
            .map(Some)
    }

    /// Waits only `patience` for another copy to let go of the folder.
    #[cfg(test)]
    pub(crate) fn with_lock_patience(mut self, patience: std::time::Duration) -> Self {
        self.lock_patience = patience;
        self
    }

    /// Keeps the backend from starting, for the reason given: nothing that
    /// needs it, the page's connection, media or the accounts' sync, gets
    /// it.
    #[cfg_attr(not(any(target_os = "android", test)), allow(dead_code))]
    pub(crate) fn unusable(mut self, why: impl Into<String>) -> Self {
        self.unusable = Some(why.into());
        self
    }

    /// Why the backend cannot start in this process, if it cannot.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub(crate) fn why_unusable(&self) -> Option<&str> {
        self.unusable.as_deref()
    }

    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    /// Opens addresses for single sign-on this way from now on.
    pub(crate) fn set_opener(&self, opener: Opener) {
        *self.opener.lock().unwrap() = Some(opener);
    }

    /// Takes the lock on the backend's folder, waiting up to `patience` for
    /// another copy of the app to let go of it. This process alone then
    /// opens and deletes the stores there while it runs, which lets the
    /// accounts' clients skip reads that only another process's writes
    /// would need (`opens_stores_alone`). While it stays held elsewhere,
    /// the backend does not start, and the page says why: it never shares
    /// the stores ([`Process::backend`]).
    pub(crate) fn take_root_lock(&self, patience: std::time::Duration) {
        if let Err(why) = self.host.take_root_lock(patience) {
            tracing::error!(%why, "the backend's folder is in use");
        }
    }

    /// The backend if it has started.
    pub(crate) fn started(&self) -> Option<&Backend> {
        self.backend.get()
    }

    /// The backend, started on first use. A start that failed is tried
    /// again by the next caller.
    pub(crate) async fn backend(&self) -> Result<Backend, String> {
        if let Some(why) = &self.unusable {
            return Err(why.clone());
        }
        // Only the process that holds the data folder's lock starts the
        // backend there. While another copy of the app holds it, a start
        // waits for that copy to end, off the async threads, and then
        // starts; past the patience it fails, and the next start (Retry on
        // the page) waits again.
        if self.backend.get().is_none() {
            let host = self.host.clone();
            let patience = self.lock_patience;
            tokio::task::spawn_blocking(move || host.take_root_lock(patience))
                .await
                .map_err(|error| format!("Dirac could not lock its data: {error}"))??;
            self.prepare_store_key().await?;
            // With the key its store is encrypted with, where there is one,
            // and once, whoever else starts the backend now.
            #[cfg(desktop)]
            {
                let _preparing = self.preparing.lock().await;
                let host = self.host.clone();
                let copy = self.thumbnail_worker_copy.clone();
                tokio::task::spawn_blocking(move || open_prefetch(&host, copy.as_deref()))
                    .await
                    .map_err(|error| format!("Dirac could not open its data: {error}"))?;
            }
        }
        let backend = self
            .backend
            .get_or_try_init(|| async {
                Backend::start_with_background(self.host.clone(), self.paused())
                    .await
                    .map_err(|error| error.message)
            })
            .await
            .cloned()?;
        #[cfg(any(target_os = "android", target_os = "ios", test))]
        Background::apply(&self.background, |paused| backend.set_background(paused));
        Ok(backend)
    }

    /// Whether the accounts are kept from syncing now.
    fn paused(&self) -> bool {
        #[cfg(any(target_os = "android", target_os = "ios", test))]
        return self.background.lock().unwrap().paused;
        #[cfg(not(any(target_os = "android", target_os = "ios", test)))]
        false
    }
}

/// Offers the media pre-fetch, held back while the computer is on a metered
/// connection or its battery. It runs while the app does, in the tray too.
/// Nothing else depends on it: where its store does not open, the app goes
/// without it. It makes thumbnails of encrypted pictures where there is a
/// program to make them ([`thumbnail_worker`]).
#[cfg(desktop)]
fn open_prefetch(host: &DirHost, worker_copy: Option<&Path>) {
    if host.prefetch().is_some() {
        return;
    }
    match host.open_prefetch() {
        Ok(()) => {
            if let Some(prefetch) = host.prefetch() {
                crate::conditions::follow(&prefetch);
                match thumbnail_worker(worker_copy) {
                    Ok(worker) => prefetch.start_thumbnails_with(worker),
                    Err(error) => tracing::warn!(%error, "no thumbnails are made here"),
                }
            }
        }
        Err(error) => tracing::error!(%error, "the media pre-fetch is not available"),
    }
}

/// The program that runs as the thumbnail worker (`dirac_thumbnails`): this
/// very one ([`crate::run_as_thumbnail_worker`]), but on Windows, where it is
/// confined before it starts and could load none of what this program links,
/// a small one of its own in the same folder. With `copy_to`, for an app that
/// runs from a package, that is a copy of it made there, and another small
/// program beside it starts it (`Worker::started_by`).
#[cfg(desktop)]
fn thumbnail_worker(copy_to: Option<&Path>) -> std::io::Result<Worker> {
    use dirac_core::prefetch::thumbnail::WORKER;

    #[cfg(not(windows))]
    let _ = copy_to;
    // This program also after an update replaced its file.
    #[cfg(target_os = "linux")]
    return Ok(Worker::new("/proc/self/exe", [WORKER]));
    #[cfg(not(any(target_os = "linux", windows)))]
    return Ok(Worker::new(std::env::current_exe()?, [WORKER]));
    #[cfg(windows)]
    {
        const PROGRAM: &str = "dirac-thumbnails.exe";
        let here = std::env::current_exe()?;
        let Some(folder) = copy_to else {
            let program = here.with_file_name(PROGRAM);
            std::fs::metadata(&program)?;
            return Ok(Worker::new(program, [WORKER]));
        };
        std::fs::create_dir_all(folder)?;
        // Made again at every start: the one there may be an earlier version's.
        let copy = |name: &str| {
            let copy = folder.join(name);
            std::fs::write(&copy, std::fs::read(here.with_file_name(name))?)?;
            Ok::<_, std::io::Error>(copy)
        };
        Ok(Worker::new(copy(PROGRAM)?, [WORKER]).started_by(copy("dirac-thumbnails-relay.exe")?))
    }
}

/// Whether the app is away, on Android and iOS: the accounts sync only while
/// it is on screen, or for a short while after it left.
#[cfg(any(target_os = "android", target_os = "ios", test))]
#[derive(Default)]
pub(crate) struct Background {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    generation: u64,
    #[cfg(any(target_os = "android", target_os = "ios"))]
    timer: Option<tauri::async_runtime::JoinHandle<()>>,
    /// Holds the process while a session renewal is under way
    /// (`Process::hold_for_renewals`).
    #[cfg(target_os = "android")]
    renewals: Option<tauri::async_runtime::JoinHandle<()>>,
    pub(crate) paused: bool,
}

#[cfg(any(target_os = "android", target_os = "ios", test))]
impl Background {
    /// Gives a backend that has just started the state of now, which may
    /// have changed while it started. Under the lock, so that a change made
    /// meanwhile cannot be overtaken by this one.
    pub(crate) fn apply(state: &Mutex<Self>, set_background: impl FnOnce(bool)) {
        let background = state.lock().unwrap();
        set_background(background.paused);
    }
}

/// How long the app may be in the background before its accounts stop
/// syncing: long enough for a look at another app, a file picker or a
/// permission prompt.
#[cfg(target_os = "android")]
const BACKGROUND_GRACE: std::time::Duration = std::time::Duration::from_secs(30);

#[cfg(any(target_os = "android", target_os = "ios"))]
impl Process {
    /// No window shows the app: the accounts do not sync until one does.
    pub(crate) fn pause_now(&self) {
        let mut background = self.background.lock().unwrap();
        background.generation += 1;
        if let Some(timer) = background.timer.take() {
            timer.abort();
        }
        background.paused = true;
        if let Some(backend) = self.backend.get() {
            backend.set_background(true);
        }
    }

    /// The activity paused: allow a short visit to a picker or another app.
    /// iOS counts its own (`ios.rs`), against the time the system gives.
    #[cfg(target_os = "android")]
    pub(crate) fn went_away(self: &Arc<Self>) {
        let mut background = self.background.lock().unwrap();
        self.hold_for_renewals(&mut background);
        if background.timer.is_some() || background.paused {
            return;
        }
        let process = self.clone();
        let generation = background.generation;
        background.timer = Some(tauri::async_runtime::spawn(async move {
            tokio::time::sleep(BACKGROUND_GRACE).await;
            let mut background = process.background.lock().unwrap();
            if background.generation != generation {
                return;
            }
            background.timer = None;
            background.paused = true;
            if let Some(backend) = process.backend.get() {
                backend.set_background(true);
            }
        }));
    }

    /// For as long as the app is off the screen, Android is asked to leave
    /// the process be whenever a session renewal is under way. It freezes a
    /// process that shows nothing after some ten seconds and may end it at
    /// any time: a renewal the homeserver carried out whose answer was never
    /// stored would leave the session with tokens the homeserver no longer
    /// takes.
    #[cfg(target_os = "android")]
    fn hold_for_renewals(self: &Arc<Self>, background: &mut Background) {
        if background.renewals.is_some() {
            return;
        }
        let process = self.clone();
        background.renewals = Some(tauri::async_runtime::spawn(async move {
            let Ok(backend) = process.backend().await else {
                return;
            };
            backend.restored().await;
            loop {
                backend.renewal_began().await;
                if let Err(error) = crate::notifier::android::hold_for_renewal().await {
                    tracing::warn!(%error, "Android was not asked for time to renew a session");
                }
                backend.renewals_ended().await;
            }
        }));
    }

    /// The process was started without a window: as after leaving the screen.
    #[cfg(target_os = "android")]
    pub(crate) fn started_unseen(self: &Arc<Self>) {
        let mut background = self.background.lock().unwrap();
        if !on_screen() {
            self.hold_for_renewals(&mut background);
        }
    }

    /// The activity is on screen: cancel the grace period and sync now.
    pub(crate) fn came_back(&self) {
        let mut background = self.background.lock().unwrap();
        background.generation += 1;
        if let Some(timer) = background.timer.take() {
            timer.abort();
        }
        #[cfg(target_os = "android")]
        if let Some(renewals) = background.renewals.take() {
            renewals.abort();
        }
        if std::mem::take(&mut background.paused)
            && let Some(backend) = self.backend.get()
        {
            backend.set_background(false);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dirac-host-process-{}",
            dirac_core::util::random_id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The only test that sets up the process's own backend: whichever way
    /// in comes second gets the first one's, started once, under one lock.
    #[tokio::test]
    async fn the_process_has_one_backend_whichever_way_in_comes_first() {
        let dir = test_dir();
        let root = dir.join("backend");
        let (first, made) = get_or_make(|| {
            Process::new(root.clone(), "Dirac test".to_owned(), None, None)
                .inspect(|process| process.take_root_lock(std::time::Duration::ZERO))
        })
        .unwrap();
        assert!(made);
        assert!(root.is_dir(), "the folder is made with the backend");
        let (second, made) = get_or_make(|| -> Result<Process, ()> {
            panic!("a second backend was made in this process")
        })
        .unwrap();
        assert!(!made);
        assert!(Arc::ptr_eq(&first, &second));
        assert!(Arc::ptr_eq(&current().unwrap(), &first));

        // Both ask at once: one start, one backend.
        assert!(first.started().is_none());
        let (a, b) = tokio::join!(first.backend(), second.backend());
        a.unwrap();
        b.unwrap();
        assert!(first.started().is_some());
        assert!(first.host.opens_stores_alone());
        // Native code that runs without a window reaches the same backend.
        drop(crate::connect_process(|_| {}).await.unwrap());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The page's storage is kept with the data, under the key the same
    /// start found or made, and comes back on the next start; where the app
    /// keeps no key, the page keeps its own.
    #[tokio::test]
    async fn the_page_s_storage_is_kept_with_the_data_and_its_key() {
        let dir = test_dir();
        let secrets = Arc::new(crate::store_key::tests::FakeStore::default());
        let start = || {
            Process::new(dir.clone(), "test".into(), None, Some(secrets.clone()))
                .unwrap()
                .with_lock_patience(std::time::Duration::ZERO)
        };
        {
            let process = start();
            let storage = process
                .page_storage()
                .await
                .unwrap()
                .expect("kept with the data");
            storage
                .write(
                    false,
                    &[("draft".into(), Some("words nobody may read".into()))],
                )
                .unwrap();
            assert!(matches!(process.encryption(), Encryption::Encrypted { .. }));
            assert!(secrets.key().is_some());
            let journal = process.page_journal().await.unwrap().expect("beside it");
            journal.put_part("file", 0, b"words in a file").unwrap();
        }
        for name in [
            dirac_core::page_storage::FILE,
            dirac_core::page_journal::FILE,
        ] {
            let file = dir.join(dirac_core::page_storage::DIR).join(name);
            let bytes = std::fs::read(&file).unwrap();
            assert!(!bytes.starts_with(b"SQLite format 3\0"));
            assert!(!bytes.windows(5).any(|w| w == b"words"));
        }
        let process = start();
        let storage = process.page_storage().await.unwrap().unwrap();
        assert_eq!(
            storage.get("draft").unwrap().as_deref(),
            Some("words nobody may read")
        );
        let journal = process.page_journal().await.unwrap().unwrap();
        assert_eq!(
            journal.part("file", 0).unwrap().as_deref(),
            Some(&b"words in a file"[..])
        );
        let android = Process::new(test_dir(), "test".into(), None, None).unwrap();
        assert!(android.page_storage().await.unwrap().is_none());
        assert!(android.page_journal().await.unwrap().is_none());
    }

    /// The pre-fetch opens once the start has the data's key, and is kept
    /// with it; where the app keeps no key, it is offered without one.
    #[cfg(desktop)]
    #[tokio::test]
    async fn the_prefetch_is_kept_with_the_key_the_start_found() {
        for encrypted in [true, false] {
            let secrets = encrypted.then(|| {
                Arc::new(crate::store_key::tests::FakeStore::default()) as Arc<dyn SecretStore>
            });
            let process = Process::new(test_dir(), "test".into(), None, secrets)
                .unwrap()
                .with_lock_patience(std::time::Duration::ZERO);
            assert!(process.host.prefetch().is_none());
            let (one, other) = tokio::join!(process.backend(), process.backend());
            one.unwrap();
            other.unwrap();
            let prefetch = process.host.prefetch().expect("offered");
            assert_eq!(prefetch.store().is_sealed(), encrypted);
        }
    }

    /// Where this build does not encrypt yet (Windows, macOS), the start
    /// leaves a folder kept in the clear exactly as it is: no key, no
    /// conversion, no page storage, no marker; the settings say why.
    #[tokio::test]
    async fn a_system_this_build_does_not_encrypt_on_keeps_its_data_as_it_is() {
        let dir = test_dir();
        let values = dir.join("values");
        std::fs::create_dir_all(&values).unwrap();
        std::fs::write(values.join("accounts.json"), "[\"slot\"]").unwrap();
        let slot = dir.join("stores").join("slot");
        std::fs::create_dir_all(&slot).unwrap();
        dirac_core::store_conversion::open_database(&slot.join("state.sqlite3"), None)
            .unwrap()
            .execute_batch("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('in the clear');")
            .unwrap();
        let before = files_in(&dir);
        let secrets = if crate::store_key::ENCRYPTS_HERE {
            None
        } else {
            #[cfg(desktop)]
            {
                crate::store_key::system_secret_store("chat.dirac.test-unused")
            }
            #[cfg(not(desktop))]
            {
                None
            }
        };
        assert!(secrets.is_none(), "this build keeps no key here");
        let process = Process::new(dir.clone(), "test".into(), None, secrets)
            .unwrap()
            .not_encrypted_yet()
            .with_lock_patience(std::time::Duration::ZERO);
        assert!(process.page_storage().await.unwrap().is_none());
        assert_eq!(process.encryption(), Encryption::NotYet);
        assert!(process.set_aside_unreadable().await.is_err());
        process.prepare_store_key().await.unwrap();
        assert!(process.host.store_key().is_none());
        assert_eq!(files_in(&dir), before);
        assert!(!dir.join(dirac_core::store_conversion::MARKER).exists());
        assert!(!dir.join(dirac_core::page_storage::DIR).exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Every file under `dir` (the lock aside), with what it holds.
    fn files_in(dir: &Path) -> std::collections::BTreeMap<PathBuf, Vec<u8>> {
        let mut files = std::collections::BTreeMap::new();
        let mut left = vec![dir.to_owned()];
        while let Some(at) = left.pop() {
            for entry in std::fs::read_dir(&at).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    left.push(path);
                } else if !path.file_name().unwrap().to_string_lossy().contains("lock") {
                    files.insert(path.clone(), std::fs::read(&path).unwrap());
                }
            }
        }
        files
    }

    #[test]
    fn a_backend_started_without_a_window_uses_the_app_s_folder() {
        // As the app resolves it: `app_data_dir()` is `getDataDir()` on
        // Android, and the backend's folder is inside.
        assert_eq!(
            android_root(Path::new("/data/user/0/chat.dirac")),
            Path::new("/data/user/0/chat.dirac/backend")
        );
    }

    #[test]
    fn a_push_is_done_with_unless_it_failed() {
        use dirac_core::push::PushOutcome;
        for outcome in [
            PushOutcome::Notified,
            PushOutcome::Cleared,
            PushOutcome::Nothing,
            PushOutcome::UnknownAccount,
        ] {
            assert!(handled(&outcome), "{outcome:?}");
        }
        assert!(!handled(&PushOutcome::Failed(
            dirac_protocol::BackendError::internal("lost")
        )));
        for code in [
            dirac_protocol::ErrorCode::Network,
            dirac_protocol::ErrorCode::Timeout,
            dirac_protocol::ErrorCode::Cancelled,
            dirac_protocol::ErrorCode::NotFound,
        ] {
            assert!(
                !handled(&PushOutcome::Failed(dirac_protocol::BackendError::new(
                    code,
                    "transient"
                ))),
                "{code:?} is tried again"
            );
        }
        assert!(
            handled(&PushOutcome::Failed(dirac_protocol::BackendError::new(
                dirac_protocol::ErrorCode::BadRequest,
                "not an event ID"
            ))),
            "a malformed push never holds its account"
        );
        // A catch-up's rooms, as Kotlin names them.
        use dirac_core::push::CatchUpRooms;
        assert_eq!(catch_up_rooms(""), CatchUpRooms::Every);
        assert_eq!(
            catch_up_rooms("3\t!a:example.test\n25\t!b:example.test\nbroken"),
            CatchUpRooms::Named(vec![
                ("!a:example.test".to_owned(), 3),
                ("!b:example.test".to_owned(), 25)
            ])
        );
        // Token changes take effect in the order Kotlin received them.
        let mut last = 0;
        assert!(newer_token(&mut last, 2));
        assert!(!newer_token(&mut last, 1), "an older change, late");
        assert!(!newer_token(&mut last, 2), "the same change again");
        assert!(newer_token(&mut last, 3));
        assert_eq!(last, 3);
        assert_eq!(
            push_platform("fcm"),
            Some(dirac_protocol::push::PushPlatform::Fcm)
        );
        assert_eq!(push_platform("hms"), None);
    }

    /// A backend started without a window has nothing to open single
    /// sign-on in until the app gives it a way.
    #[test]
    fn the_opener_is_the_app_s_once_it_has_one() {
        let dir = test_dir();
        let process =
            Process::new(dir.join("backend"), "Dirac test".to_owned(), None, None).unwrap();
        assert!(process.host.open_url("https://example.org").is_err());
        let opened = Arc::new(Mutex::new(Vec::new()));
        process.set_opener({
            let opened = opened.clone();
            Arc::new(move |url: &str| {
                opened.lock().unwrap().push(url.to_owned());
                Ok(())
            })
        });
        process.host.open_url("https://example.org/sso").unwrap();
        assert_eq!(*opened.lock().unwrap(), ["https://example.org/sso"]);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The backend starts with the accounts' sync paused when the process
    /// is away from the first moment, and is told of any change made while
    /// it started.
    #[tokio::test]
    async fn a_backend_starts_in_the_state_of_the_moment() {
        let dir = test_dir();
        let process = Process::with_host(DirHost::new(&dir, "Dirac test"), dir.clone());
        process.background.lock().unwrap().paused = true;
        assert!(process.paused());
        let mut told = None;
        Background::apply(&process.background, |paused| told = Some(paused));
        assert_eq!(told, Some(true));
        process.backend().await.unwrap();
        process.background.lock().unwrap().paused = false;
        Background::apply(&process.background, |paused| told = Some(paused));
        assert_eq!(told, Some(false));
        let _ = std::fs::remove_dir_all(dir);
    }
}
