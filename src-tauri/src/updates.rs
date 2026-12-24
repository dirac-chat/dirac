//! Updates of the app: looks for one when `update_checks` says so or the
//! user asks, asks whether to install it, and installs it as `update` says.
//! What is under way shows in the item of the tray menu (and of the app menu
//! on macOS) and on the About page of Settings; what is asked and answered
//! shows where the user asked (`questions`), one question at a time.

use std::{
    hash::{BuildHasher, Hasher, RandomState},
    sync::{Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant, SystemTime},
};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Error, Update, UpdaterExt};

#[cfg(windows)]
use crate::{after_restart, update_window};
use crate::{
    desktop,
    questions::{self, Kind, View, Words},
    store::{store, Store},
    update,
    update_checks::{By, Checks, Choice, Item, Pending, Show, Stage, EVERY},
};

/// The item in the tray menu, and in the app menu on macOS.
pub(crate) const ITEM_ID: &str = "check-for-updates";
const CHANGED_EVENT: &str = "updates-changed";

/// How long a look may take: the item cannot be chosen meanwhile.
const LOOK_PATIENCE: Duration = Duration::from_secs(30);
/// How long a download may stand still.
const DOWNLOAD_PATIENCE: Duration = Duration::from_secs(60);

pub(crate) struct Updates {
    checks: Mutex<Checks>,
    /// Something changed that says when to look next.
    changed: tokio::sync::Notify,
    /// The update found last.
    found: Mutex<Option<Update>>,
    /// The question, answer or progress that is open, or was last.
    question: Mutex<Option<u64>>,
    /// What each revision of that question offered: taken is what was shown.
    offered: Mutex<Vec<(u64, Update)>>,
}

impl Updates {
    fn checks(&self) -> MutexGuard<'_, Checks> {
        self.checks.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn found(&self) -> Option<Update> {
        self.found
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }
}

/// Whether this copy of the app updates itself. Not a development or test
/// build, whose configuration names no feed, and on Linux only one of the
/// packages a release has, installed as that package: a distribution's own
/// build is the distribution's to update, and the updater would put an
/// AppImage in the place of its program. Never a copy from a store, which the
/// store updates.
pub(crate) fn supported(app: &AppHandle) -> bool {
    if store().is_some() {
        return false;
    }
    if cfg!(feature = "update-test") {
        return true;
    }
    if cfg!(debug_assertions) {
        return false;
    }
    let has_feed = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|updater| updater.get("endpoints"))
        .and_then(|endpoints| endpoints.as_array())
        .is_some_and(|endpoints| !endpoints.is_empty());
    has_feed && installed_to_update(app)
}

#[cfg(not(target_os = "linux"))]
fn installed_to_update(_app: &AppHandle) -> bool {
    true
}

#[cfg(target_os = "linux")]
fn installed_to_update(app: &AppHandle) -> bool {
    use tauri::utils::{config::BundleType, platform::bundle_type};
    let there = |program: &str| {
        std::env::var_os("PATH").is_some_and(|path| {
            std::env::split_paths(&path).any(|folder| folder.join(program).is_file())
        })
    };
    match bundle_type() {
        Some(BundleType::AppImage) => app.env().appimage.is_some(),
        Some(BundleType::Deb) => there("dpkg"),
        Some(BundleType::Rpm) => there("rpm"),
        _ => false,
    }
}

/// What a test build (the feature `update-test`) is told by its environment.
pub(crate) fn told_to_test(name: &str) -> Option<String> {
    cfg!(feature = "update-test")
        .then(|| std::env::var(name).ok())
        .flatten()
}

/// Begins looking for updates, now and from time to time. Once the menus
/// are there.
pub(crate) fn start(app: &AppHandle) {
    if store().is_some() {
        return;
    }
    #[cfg(windows)]
    let failed = {
        update_window::tidy(&app.package_info().version.to_string());
        std::env::args_os().any(|arg| arg == update_window::UPDATE_FAILED)
    };
    if !supported(app) {
        #[cfg(windows)]
        if failed {
            tell_update_failed(app);
        }
        return;
    }
    let every = told_to_test("DIRAC_TEST_UPDATE_EVERY_SECS")
        .and_then(|secs| secs.parse().ok())
        .map_or(EVERY, Duration::from_secs);
    app.manage(Updates {
        checks: Mutex::new(Checks::new(SystemTime::now(), every)),
        changed: tokio::sync::Notify::new(),
        found: Mutex::new(None),
        question: Mutex::new(None),
        offered: Mutex::new(Vec::new()),
    });
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Said before the first look, which would offer the update again
        // at once.
        #[cfg(windows)]
        if failed {
            update_failed(&app).await;
        }
        let updates = app.state::<Updates>();
        loop {
            let wait = updates.checks().wait(SystemTime::now());
            if wait == Some(Duration::ZERO) {
                look(&app).await;
                continue;
            }
            let due = async {
                match wait {
                    Some(wait) => tokio::time::sleep(wait).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                () = due => {}
                () = updates.changed.notified() => {}
                () = dirac_host_tauri::came_back() => {
                    updates.checks().came_back(SystemTime::now());
                }
            }
        }
    });
}

/// Says that the update the update window ran could not be installed: this
/// is still the version that was there.
#[cfg(windows)]
pub(crate) fn tell_update_failed(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move { update_failed(&app).await });
}

#[cfg(windows)]
async fn update_failed(app: &AppHandle) {
    let asked_in = after_restart::asked_in();
    // A tab that asked for the update finds the app again within seconds.
    if let Some(View::Tab(name)) = &asked_in {
        for _ in 0..40 {
            if dirac_host_tauri::browser::tab_is_open(app, name) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }
    let views = questions::still_there(app, asked_in.as_slice());
    let words = Words::tell(
        Kind::Warning,
        NOT_INSTALLED,
        format!("This is still Dirac {}.", app.package_info().version),
    );
    let id = questions::ask(app, words, &views, true);
    questions::answer_to(app, id).await;
}

/// The window is in use again: a look that came due while the computer
/// slept is made now, where nothing else said that it woke up, and an update
/// found while the window was away is asked about.
pub(crate) fn in_use(app: &AppHandle) {
    questions::sweep(app);
    if let Some(updates) = app.try_state::<Updates>() {
        updates.changed.notify_one();
        ask_due(app);
    }
}

/// The menu item was chosen, or the button in Settings or the tile on the
/// rail pressed in `view`: what comes of it shows there. Without a view, in
/// the system's box, for a page that shows no questions.
pub(crate) fn choose(app: &AppHandle, view: Option<View>) {
    let Some(updates) = app.try_state::<Updates>() else {
        return;
    };
    questions::sweep(app);
    let choice = updates.checks().choose();
    match choice {
        Choice::Show if show(app, view.as_ref()) => {}
        // What was open is gone without a word: looked for anew.
        Choice::Show | Choice::Look => {
            if choice == Choice::Show {
                change(app, Checks::closed);
            }
            if !change(app, |checks| checks.begin(By::User)) {
                return;
            }
            let known = change(app, Checks::offer_known).and_then(|_| updates.found());
            match known {
                Some(update) => offer(app, update, view.as_slice(), false),
                None => {
                    present(app, looking(), view.as_slice(), false);
                }
            }
            let app = app.clone();
            tauri::async_runtime::spawn(async move { finish_look(&app).await });
        }
        Choice::Restart => desktop::ask_to_restart(app, view),
        // A look of the app's own answers now, or a download goes on.
        Choice::Nothing => {
            if !show(app, view.as_ref()) && updates.checks().looks() {
                present(app, looking(), view.as_slice(), false);
            }
        }
    }
}

/// Shows what is open in `view` too. Whether anything is.
fn show(app: &AppHandle, view: Option<&View>) -> bool {
    let Some(id) = open_question(app) else {
        return false;
    };
    match view {
        Some(view) => questions::show_in(app, id, view.clone()),
        None => questions::show_boxed(app, id),
    }
    true
}

fn open_question(app: &AppHandle) -> Option<u64> {
    let updates = app.state::<Updates>();
    let id = *updates
        .question
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    id.filter(|id| questions::is_open(app, *id))
}

/// Says this in the question that is open, or opens one in `views` (none:
/// in the system's box). Returns the revision.
fn present(app: &AppHandle, words: Words, views: &[View], unasked: bool) -> u64 {
    let updates = app.state::<Updates>();
    let mut question = updates
        .question
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    if let Some(id) = question.filter(|id| questions::is_open(app, *id)) {
        return questions::say(app, id, words);
    }
    let id = questions::ask(app, words, views, unasked);
    *question = Some(id);
    if views.is_empty() {
        questions::show_boxed(app, id);
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move { attend(&app, id).await });
    id
}

/// Offers `update`: in the question that is open, or in `views`.
fn offer(app: &AppHandle, update: Update, views: &[View], unasked: bool) {
    let updates = app.state::<Updates>();
    // Held until the revision is noted, which an answer looks for.
    let mut offered = updates
        .offered
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    let rev = present(app, offer_words(&update), views, unasked);
    offered.push((rev, update));
    // An answer is for the words before these at the oldest.
    let old = offered.len().saturating_sub(8);
    offered.drain(..old);
}

/// Waits for the answers to a question for as long as it is open, and does
/// what they say.
async fn attend(app: &AppHandle, id: u64) {
    while let Some(rev) = questions::answer_to(app, id).await {
        let update = app
            .state::<Updates>()
            .offered
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .find(|(offered, _)| *offered == rev)
            .map(|(_, update)| update.clone());
        match update {
            Some(update) => install(app, id, update).await,
            None => questions::close(app, id),
        }
        if !questions::is_open(app, id) {
            return;
        }
    }
    closed(app);
}

/// What the item says now; `None` in an app that does not update itself.
pub(crate) fn item(app: &AppHandle) -> Option<Item> {
    Some(app.try_state::<Updates>()?.checks().item())
}

/// The item for Settings, where it is a button, and the update not yet in
/// place for the tile at the top of the rail.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct UpdatesItem {
    label: String,
    enabled: bool,
    /// The version of that update.
    version: Option<String>,
    /// It is being downloaded.
    downloading: bool,
    /// It is in place, and runs once the app restarts.
    restart: bool,
    /// The store that updates this copy, by its name: the button opens it.
    #[serde(rename = "byStore", skip_serializing_if = "Option::is_none")]
    by_store: Option<&'static str>,
}

impl UpdatesItem {
    fn of(checks: &Checks) -> Self {
        let Item { label, enabled } = checks.item();
        let (version, stage) = match checks.pending() {
            Some(Pending { version, stage }) => (Some(version), Some(stage)),
            None => (None, None),
        };
        Self {
            label,
            enabled,
            version,
            downloading: stage == Some(Stage::Downloading),
            restart: stage == Some(Stage::Installed),
            by_store: None,
        }
    }

    /// In a copy that `store` updates.
    fn by(store: &'static Store) -> Self {
        Self {
            label: format!("Open {}", store.name),
            enabled: true,
            version: None,
            downloading: false,
            restart: false,
            by_store: Some(store.name),
        }
    }
}

/// What the page is told, now; `None` in an app that does not update itself.
fn shown(app: &AppHandle) -> Option<UpdatesItem> {
    Some(UpdatesItem::of(&app.try_state::<Updates>()?.checks()))
}

#[tauri::command]
pub fn updates_item(app: AppHandle) -> Option<UpdatesItem> {
    match store() {
        Some(store) => Some(UpdatesItem::by(store)),
        None => shown(&app),
    }
}

#[tauri::command]
pub fn updates_choose(app: AppHandle, webview: tauri::Webview) {
    updates_choose_in(&app, View::of(Some(webview.label()), None));
}

pub(crate) fn updates_choose_in(app: &AppHandle, view: Option<View>) {
    if let Some(store) = store() {
        use tauri_plugin_opener::OpenerExt;
        if let Err(err) = app.opener().open_url(store.updates, None::<&str>) {
            eprintln!("failed to open the {}: {err}", store.name);
        }
        return;
    }
    choose(app, view);
}

/// Changes what is under way, and shows it.
fn change<T>(app: &AppHandle, act: impl FnOnce(&mut Checks) -> T) -> T {
    let updates = app.state::<Updates>();
    let done = act(&mut updates.checks());
    updates.changed.notify_one();
    let shown_in = app.clone();
    // Read on the main thread, where the items are: the last change wins.
    let _ = app.run_on_main_thread(move || {
        let Some(item) = item(&shown_in) else {
            return;
        };
        desktop::show_update_item(&shown_in, &item);
        if let Some(shown) = shown(&shown_in) {
            let _ = shown_in.emit(CHANGED_EVENT, shown);
        }
    });
    done
}

/// The app looks by itself.
async fn look(app: &AppHandle) {
    if change(app, |checks| checks.begin(By::App)) {
        finish_look(app).await;
    }
}

/// Looks, and says what came of it where someone waits for it.
async fn finish_look(app: &AppHandle) {
    let found = find(app).await;
    if let Err(error) = &found {
        eprintln!("failed to check for updates: {error}");
    }
    if let Ok(Some(update)) = &found {
        *app.state::<Updates>()
            .found
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = Some(update.clone());
        // The version that is offered already, as its file is described now.
        for (_, offered) in app
            .state::<Updates>()
            .offered
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter_mut()
            .filter(|(_, offered)| offered.version == update.version)
        {
            *offered = update.clone();
        }
    }
    let version = match &found {
        Ok(update) => Ok(update.as_ref().map(|update| update.version.as_str())),
        Err(_) => Err(()),
    };
    let chance = RandomState::new().build_hasher().finish() as f64 / u64::MAX as f64;
    questions::sweep(app);
    let on_screen = desktop::main_window_on_screen(app);
    let show = change(app, |checks| {
        checks.looked(version, SystemTime::now(), chance, on_screen)
    });
    // What is shown stays open as long as the user leaves it, while the app
    // goes on looking. Someone who asked has a question open already, in
    // which this shows; the app's own offer opens one in the window.
    match show {
        Show::Nothing => {}
        Show::Newer(_) | Show::Offer { .. } => {
            if let Some(update) = app.state::<Updates>().found() {
                offer(app, update, &[View::Window], true);
            }
        }
        Show::Answer => {
            let words = match &found {
                Ok(_) => Words::tell(
                    Kind::Plain,
                    "Dirac is up to date",
                    format!("Version {}", app.package_info().version),
                ),
                Err(error) => Words::tell(Kind::Warning, NO_ANSWER, reason(error)),
            };
            present(app, words, &[questions::from_the_tray(app)], false);
        }
    }
}

/// What is open was closed: an update that waited for that is asked about.
fn closed(app: &AppHandle) {
    change(app, Checks::closed);
    ask_due(app);
}

/// The main window was restored or shown: an update found while it was
/// away is asked about. Focus alone does not say it, for a window restored
/// from the taskbar is focused while it is still minimized.
pub(crate) fn window_back(app: &AppHandle) {
    questions::sweep(app);
    let Some(updates) = app.try_state::<Updates>() else {
        return;
    };
    if updates.checks().waits() {
        ask_due(app);
    }
}

/// Asks about the update that waited for the window to be on screen, or for
/// what was open to be closed, if that is now so.
fn ask_due(app: &AppHandle) {
    let on_screen = desktop::main_window_on_screen(app);
    if change(app, |checks| checks.due(on_screen)).is_some() {
        if let Some(update) = app.state::<Updates>().found() {
            offer(app, update, &[View::Window], true);
        }
    }
}

async fn find(app: &AppHandle) -> tauri_plugin_updater::Result<Option<Update>> {
    // The updater has its own reqwest client, covered by neither the webview
    // proxy nor plugin-http: without this, every look would beacon the
    // user's real IP to the release host even with a proxy configured.
    let mut updater = app
        .updater_builder()
        .timeout(LOOK_PATIENCE)
        .configure_client(|client| client.read_timeout(DOWNLOAD_PATIENCE));
    if let Some(proxy) = desktop::launch_proxy_for_native() {
        updater = updater.proxy(proxy);
    }
    if let Some(feed) = told_to_test("DIRAC_TEST_UPDATE_FEED") {
        updater = updater.endpoints(vec![feed.parse()?])?;
    }
    if let Some(key) = told_to_test("DIRAC_TEST_UPDATE_KEY") {
        updater = updater.pubkey(key);
    }
    updater.build()?.check().await
}

const NO_ANSWER: &str = "Could not check for updates";
const NOT_INSTALLED: &str = "Could not install the update";

fn looking() -> Words {
    Words::busy("Checking for updates…", "Close")
}

/// The question about an update.
fn offer_words(update: &Update) -> Words {
    Words {
        kind: Kind::Plain,
        title: format!("Dirac {} is available", update.version),
        text: None,
        notes: notes(&update.raw_json, update.body.as_deref()),
        notes_in_box: update.body.as_deref().map(|body| cut(body.trim(), 600)),
        yes: Some("Install".to_owned()),
        also: None,
        enter: false,
        no: "Later".to_owned(),
        progress: None,
    }
}

/// The most of a release's notes that is shown: beyond any there were.
const NOTES_LIMIT: usize = 64 * 1024;

/// What the update file says of the new version: its whole notes, or, in a
/// file without them, the line that says where they are. Shown as text.
fn notes(file: &serde_json::Value, body: Option<&str>) -> Option<String> {
    let text = file
        .get("changes")
        .and_then(|changes| changes.as_str())
        .map(str::trim)
        .filter(|changes| !changes.is_empty())
        .or(body.map(str::trim))
        .filter(|text| !text.is_empty())?;
    Some(cut(text, NOTES_LIMIT))
}

fn cut(text: &str, longest: usize) -> String {
    let end = (0..=longest.min(text.len()))
        .rev()
        .find(|at| text.is_char_boundary(*at));
    text[..end.unwrap_or(0)].to_owned()
}

/// Installs the update that was taken, and says how it goes in the question
/// it was taken in.
async fn install(app: &AppHandle, id: u64, update: Update) {
    if !change(app, Checks::download) {
        questions::close(app, id);
        return;
    }
    let asked_in = questions::views(app, id);
    let version = update.version.clone();
    questions::say(
        app,
        id,
        Words::busy(format!("Downloading Dirac {version}…"), "Hide"),
    );
    // Downloaded and checked first; then submissions stop and a message
    // still being prepared is asked about, right before what closes the app
    // (see `update`).
    let mut steps = AppUpdate {
        app: app.clone(),
        id,
        asked_in: asked_in.clone(),
        update,
        #[cfg(windows)]
        window: None,
        install_failed: false,
        restart_after_tell: false,
    };
    match update::install(&mut steps, cfg!(target_os = "windows")).await {
        Ok(update::Outcome::InstalledForNextStart) => {
            change(app, Checks::installed);
            questions::close(app, id);
        }
        // The app ends.
        Ok(update::Outcome::Installing | update::Outcome::Restarted) => {}
        Ok(update::Outcome::Dropped) => {
            change(app, Checks::not_installed);
            questions::close(app, id);
            ask_due(app);
        }
        Err(error) => {
            eprintln!("failed to install the update: {error}");
            change(app, Checks::install_failed);
            // Where the update was asked for: in place of its progress, if
            // that still shows there.
            let views = questions::still_there(app, &asked_in);
            if steps.restart_after_tell || questions::views(app, id) != views {
                questions::close(app, id);
            }
            let words = Words::tell(Kind::Warning, NOT_INSTALLED, reason(&error));
            if steps.restart_after_tell {
                let told = questions::ask(app, words, &views, false);
                questions::answer_to(app, told).await;
                desktop::restart(app, &asked_in);
                return;
            }
            present(app, words, &views, false);
        }
    }
}

/// Why it failed, for someone who does not read logs.
fn reason(error: &Error) -> String {
    let proxied = desktop::launch_proxy_for_native().is_some();
    match error {
        Error::Reqwest(error) if error.is_timeout() => "The server took too long to answer.",
        Error::Reqwest(error) if error.is_body() || error.is_decode() => {
            "The download broke off before it was complete."
        }
        Error::Reqwest(error) if error.is_connect() && proxied => {
            "The server could not be reached through the proxy."
        }
        Error::Reqwest(error) if error.is_connect() => {
            "The server could not be reached. Check your internet connection."
        }
        Error::Reqwest(_) | Error::Network(_) | Error::Serialization(_) => {
            "The server's answer could not be read."
        }
        Error::ReleaseNotFound => "The server did not say which version is the latest.",
        Error::TargetNotFound(_) | Error::TargetsNotFound(_) => {
            "The new version has no update for this kind of installation."
        }
        Error::Minisign(_)
        | Error::Base64(_)
        | Error::SignatureUtf8(_)
        | Error::SignedVersionMismatch { .. }
        | Error::MissingSignedVersion => {
            "The download is not what Dirac's publisher signed, so it was not installed."
        }
        Error::AuthenticationFailed => "The system did not allow the installation.",
        // ERROR_DISK_FULL, ERROR_HANDLE_DISK_FULL
        Error::Io(error) if matches!(error.raw_os_error(), Some(112 | 39)) => {
            "There is not enough free space on the disk for the update."
        }
        other => return other.to_string(),
    }
    .to_owned()
}

struct AppUpdate {
    app: AppHandle,
    /// The question it was taken in, and where that showed.
    id: u64,
    asked_in: Vec<View>,
    update: Update,
    /// What the user sees of the update from Install on (Windows).
    #[cfg(windows)]
    window: Option<update_window::Window>,
    /// Set when `install` fails after `end` already stopped the backend: the
    /// restart waits until the user has been told why.
    install_failed: bool,
    restart_after_tell: bool,
}

impl update::Steps for AppUpdate {
    type Error = Error;

    async fn download(&mut self) -> Result<Vec<u8>, Self::Error> {
        #[cfg(windows)]
        {
            let app = self.app.clone();
            let version = self.update.version.clone();
            self.window = tauri::async_runtime::spawn_blocking(move || {
                update_window::Window::open(&app, &version)
            })
            .await
            .ok()
            .flatten();
            if self.window.is_some() {
                // It stands for the app's windows.
                questions::leave_windows(&self.app, self.id);
            }
        }
        let mut done = 0u64;
        let mut said = Instant::now();
        // Checks the signature too.
        let bytes = self
            .update
            .download(
                |chunk, total| {
                    done += chunk as u64;
                    #[cfg(windows)]
                    if let Some(window) = self.window.as_mut() {
                        window.got(done, total);
                    }
                    let whole = total.filter(|total| *total > 0);
                    if let Some(whole) = whole {
                        if said.elapsed() >= Duration::from_millis(200) || done == whole {
                            said = Instant::now();
                            let share = (done as f64 / whole as f64).min(1.0);
                            questions::progress(&self.app, self.id, share);
                        }
                    }
                },
                || {},
            )
            .await;
        #[cfg(windows)]
        if bytes.is_err() {
            // The answer comes over the main window.
            self.window = None;
        }
        if bytes.is_ok() && questions::is_open(&self.app, self.id) {
            let version = &self.update.version;
            let words = Words::busy(format!("Installing Dirac {version}…"), "Hide");
            questions::say(&self.app, self.id, words);
        }
        bytes
    }

    async fn hold_submissions(&mut self) -> Option<bool> {
        desktop::hold_submissions(&self.app).await
    }

    fn release_submissions(&mut self) {
        // Not installed now: the main window is back.
        #[cfg(windows)]
        {
            self.window = None;
        }
        desktop::release_submissions(&self.app);
    }

    async fn confirm(&mut self, known: bool) -> bool {
        let _held = desktop::keep_holding(&self.app);
        // Asked where the update was: the main window comes back for it if
        // it was open.
        #[cfg(windows)]
        if let Some(window) = self.window.as_mut() {
            window.hide();
        }
        let views = questions::still_there(&self.app, &self.asked_in);
        let go_on = desktop::ask_before_restart(&self.app, &views, known).await;
        #[cfg(windows)]
        if go_on {
            if let Some(window) = self.window.as_mut() {
                window.show();
            }
        }
        go_on
    }

    async fn end(&mut self) {
        #[cfg(windows)]
        {
            let away = self.window.as_ref().map_or_else(
                || !desktop::main_window_shown(&self.app),
                update_window::Window::found_it_away,
            );
            after_restart::keep(&self.app, away, &self.asked_in);
        }
        let _held = desktop::keep_holding(&self.app);
        let app = self.app.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || dirac_host_tauri::end(&app)).await;
    }

    fn install(&mut self, bytes: Vec<u8>) -> Result<(), Self::Error> {
        #[cfg(windows)]
        if let Some(window) = self.window.as_mut() {
            // A program, which the window runs; anything else (an archive)
            // goes the updater's own way.
            if bytes.starts_with(b"MZ") {
                use update_window::InstallError;
                match window.install(&self.update.version, &bytes) {
                    // As the updater's own run of the installer does.
                    Ok(()) => std::process::exit(0),
                    Err(InstallError::Passive) => {
                        self.window = None;
                    }
                    Err(error) => {
                        self.window = None;
                        self.install_failed = true;
                        return Err(match error {
                            InstallError::Write(error) => Error::Io(error),
                            InstallError::Refused => Error::AuthenticationFailed,
                            InstallError::WindowGone => Error::Io(std::io::Error::other(
                                "The update window closed before the installation, so nothing was \
                                 installed.",
                            )),
                            InstallError::NotStarted(code) => {
                                Error::Io(std::io::Error::other(format!(
                                    "The installer could not be started (Windows error {code})."
                                )))
                            }
                            InstallError::Passive => unreachable!(),
                        });
                    }
                }
            } else {
                self.window = None;
            }
        }
        let result = self.update.install(bytes);
        if result.is_err() {
            self.install_failed = true;
        }
        result
    }

    fn restart(&mut self) {
        if self.install_failed {
            self.restart_after_tell = true;
            return;
        }
        desktop::restart(&self.app, &self.asked_in);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_copy_from_a_store_names_the_store_that_updates_it() {
        static STORE: Store = Store {
            name: "Example Store",
            updates: "example-store://updates",
        };
        assert_eq!(
            serde_json::to_value(UpdatesItem::by(&STORE)).unwrap(),
            serde_json::json!({
                "label": "Open Example Store",
                "enabled": true,
                "version": null,
                "downloading": false,
                "restart": false,
                "byStore": "Example Store",
            })
        );
    }

    #[test]
    fn the_whole_notes_are_shown_where_the_update_file_has_them() {
        let link = "Release notes: https://example.org/v2.1.0";
        let file = serde_json::json!({ "notes": link, "changes": "\n- A new thing.\n" });
        assert_eq!(notes(&file, Some(link)).as_deref(), Some("- A new thing."));
        for file in [
            serde_json::json!({ "notes": link }),
            serde_json::json!({ "notes": link, "changes": " " }),
            serde_json::json!({ "notes": link, "changes": 7 }),
        ] {
            assert_eq!(notes(&file, Some(link)).as_deref(), Some(link));
        }
        assert_eq!(notes(&serde_json::json!({}), Some(" ")), None);
        let long = serde_json::json!({ "changes": "ä".repeat(NOTES_LIMIT) });
        assert_eq!(notes(&long, None).unwrap().len(), NOTES_LIMIT);
    }

    #[test]
    fn the_page_hears_the_update_not_yet_in_place() {
        let start = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
        let mut checks = Checks::new(start, EVERY);
        assert_eq!(
            serde_json::to_value(UpdatesItem::of(&checks)).unwrap(),
            serde_json::json!({
                "label": "Check for Updates…",
                "enabled": true,
                "version": null,
                "downloading": false,
                "restart": false,
            })
        );
        checks.begin(By::App);
        checks.looked(Ok(Some("2.1.0")), start, 0.0, true);
        checks.closed();
        assert_eq!(
            serde_json::to_value(UpdatesItem::of(&checks)).unwrap(),
            serde_json::json!({
                "label": "Install Update 2.1.0…",
                "enabled": true,
                "version": "2.1.0",
                "downloading": false,
                "restart": false,
            })
        );
        checks.download();
        assert_eq!(
            serde_json::to_value(UpdatesItem::of(&checks)).unwrap(),
            serde_json::json!({
                "label": "Downloading Update…",
                "enabled": false,
                "version": "2.1.0",
                "downloading": true,
                "restart": false,
            })
        );
        checks.installed();
        assert_eq!(
            serde_json::to_value(UpdatesItem::of(&checks)).unwrap(),
            serde_json::json!({
                "label": "Restart to Update",
                "enabled": true,
                "version": "2.1.0",
                "downloading": false,
                "restart": true,
            })
        );
    }
}
