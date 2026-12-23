//! Updates of the app: looks for one when `update_checks` says so or the
//! user asks, asks whether to install it, and installs it as `update` says.
//! What is under way shows in the item of the tray menu (and of the app menu
//! on macOS) and on the About page of Settings.

use std::{
    hash::{BuildHasher, Hasher, RandomState},
    sync::{Mutex, MutexGuard, PoisonError},
    time::{Duration, SystemTime},
};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Error, Update, UpdaterExt};

#[cfg(windows)]
use crate::update_window;
use crate::{
    desktop,
    message_box::{self, Manner, Question},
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
    /// The update found last: the one asked about, and installed when the
    /// user takes it.
    found: Mutex<Option<Update>>,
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
fn told_to_test(name: &str) -> Option<String> {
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
                look(&app, By::App).await;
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
    let question = Question {
        title: "Could not install the update".to_owned(),
        message: format!(
            "The update could not be installed, so this is still Dirac {}, as it was \
             before. Dirac offers the update again when it next looks for one.",
            app.package_info().version
        ),
        warning: true,
        buttons: Vec::new(),
        update: false,
    };
    message_box::ask_user(app, question).await;
}

/// The window is in use again: a look that came due while the computer
/// slept is made now, where nothing else said that it woke up, and an update
/// found while the window was away is asked about.
pub(crate) fn in_use(app: &AppHandle) {
    if let Some(updates) = app.try_state::<Updates>() {
        updates.changed.notify_one();
        ask_due(app);
    }
}

/// The menu item was chosen, or the button in Settings.
pub(crate) fn choose(app: &AppHandle) {
    let Some(updates) = app.try_state::<Updates>() else {
        return;
    };
    let choice = updates.checks().choose();
    match choice {
        Choice::Look => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move { look(&app, By::User).await });
        }
        Choice::Show => message_box::raise(app),
        Choice::Restart => desktop::ask_to_restart(app),
        Choice::Nothing => {}
    }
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
pub fn updates_choose(app: AppHandle) {
    if let Some(store) = store() {
        use tauri_plugin_opener::OpenerExt;
        if let Err(err) = app.opener().open_url(store.updates, None::<&str>) {
            eprintln!("failed to open the {}: {err}", store.name);
        }
        return;
    }
    choose(&app);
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

async fn look(app: &AppHandle, by: By) {
    if !change(app, |checks| checks.begin(by)) {
        return;
    }
    let found = find(app).await;
    if let Err(error) = &found {
        eprintln!("failed to check for updates: {error}");
    }
    if let Ok(Some(update)) = &found {
        *app.state::<Updates>()
            .found
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = Some(update.clone());
    }
    let version = match &found {
        Ok(update) => Ok(update.as_ref().map(|update| update.version.as_str())),
        Err(_) => Err(()),
    };
    let chance = RandomState::new().build_hasher().finish() as f64 / u64::MAX as f64;
    let on_screen = desktop::main_window_on_screen(app);
    let show = change(app, |checks| {
        checks.looked(version, SystemTime::now(), chance, on_screen)
    });
    // What is shown stays open as long as the user leaves it, while the app
    // goes on looking.
    let app = app.clone();
    match show {
        Show::Nothing => {}
        Show::Newer(_) => {
            if let Some(update) = app.state::<Updates>().found() {
                message_box::retell(&app, prompt(&update));
            }
        }
        Show::Offer { asked, .. } => {
            let manner = if on_screen {
                Manner::Over { take_focus: asked }
            } else {
                Manner::InFront
            };
            tauri::async_runtime::spawn(async move { offer(&app, manner).await });
        }
        Show::Answer => {
            let manner = if on_screen {
                Manner::Over { take_focus: true }
            } else {
                Manner::InFront
            };
            let (title, message, warning) = match &found {
                Ok(_) => {
                    let version = &app.package_info().version;
                    let message = format!("You have the latest version, {version}.");
                    ("Dirac is up to date", message, false)
                }
                Err(error) => ("Could not check for updates", reason(error), true),
            };
            tauri::async_runtime::spawn(async move {
                tell(&app, title, message, warning, manner).await;
                closed(&app);
            });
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
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            offer(&app, Manner::Over { take_focus: false }).await;
        });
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

/// The question about an update.
fn prompt(update: &Update) -> String {
    let mut prompt = format!("Dirac {} is available.", update.version);
    if let Some(body) = update
        .body
        .as_deref()
        .map(str::trim)
        .filter(|body| !body.is_empty())
    {
        prompt.push_str("\n\n");
        prompt.push_str(body);
    }
    prompt.push_str("\n\nInstall this update now?");
    prompt
}

/// Asks whether to install the update found last, and does it. A newer one
/// found while the question is open takes its place there.
async fn offer(app: &AppHandle, manner: Manner) {
    let Some(update) = app.state::<Updates>().found() else {
        closed(app);
        return;
    };
    let question = Question {
        title: "Update Available".to_owned(),
        message: prompt(&update),
        warning: false,
        buttons: vec!["Install".to_owned(), "Later".to_owned()],
        update: true,
    };
    // It may stay open for days.
    if message_box::ask(app, question, manner).await != Some(0) {
        closed(app);
        return;
    }
    let Some(update) = app.state::<Updates>().found() else {
        closed(app);
        return;
    };

    change(app, Checks::download);
    // Downloaded and checked first; then submissions stop and a message
    // still being prepared is asked about, right before what closes the app
    // (see `update`).
    let mut steps = AppUpdate {
        app: app.clone(),
        update,
        #[cfg(windows)]
        window: None,
        install_failed: false,
        restart_after_tell: false,
    };
    match update::install(&mut steps, cfg!(target_os = "windows")).await {
        Ok(update::Outcome::InstalledForNextStart) => change(app, Checks::installed),
        // The app ends.
        Ok(update::Outcome::Installing | update::Outcome::Restarted) => {}
        Ok(update::Outcome::Dropped) => {
            change(app, Checks::not_installed);
            ask_due(app);
        }
        Err(error) => {
            eprintln!("failed to install the update: {error}");
            change(app, Checks::install_failed);
            let manner = if desktop::main_window_on_screen(app) {
                Manner::Over { take_focus: true }
            } else {
                Manner::InFront
            };
            tell(
                app,
                "Could not install the update",
                reason(&error),
                true,
                manner,
            )
            .await;
            closed(app);
            if steps.restart_after_tell {
                app.restart();
            }
        }
    }
}

/// Shows an answer, and waits until it is closed.
async fn tell(app: &AppHandle, title: &str, message: String, warning: bool, manner: Manner) {
    let answer = Question {
        title: title.to_owned(),
        message,
        warning,
        buttons: Vec::new(),
        update: true,
    };
    message_box::ask(app, answer, manner).await;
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
            let window = &mut self.window;
            let mut done = 0u64;
            // Checks the signature too.
            let bytes = self
                .update
                .download(
                    |chunk, total| {
                        done += chunk as u64;
                        if let Some(window) = window.as_mut() {
                            window.got(done, total);
                        }
                    },
                    || {},
                )
                .await;
            if bytes.is_err() {
                // The answer comes over the main window.
                self.window = None;
            }
            bytes
        }
        #[cfg(not(windows))]
        // Checks the signature too.
        self.update.download(|_, _| {}, || {}).await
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

    fn postponed(&mut self, outcome: &update::Outcome) {
        desktop::tell_update_postponed(
            &self.app,
            matches!(outcome, update::Outcome::InstalledForNextStart),
        );
    }

    async fn confirm(&mut self) -> bool {
        let _held = desktop::keep_holding(&self.app);
        // Asked over the main window, which comes back for it.
        #[cfg(windows)]
        if let Some(window) = self.window.as_mut() {
            window.hide();
        }
        let go_on = desktop::confirm_losing_sends(&self.app, desktop::Leave::Restart).await;
        #[cfg(windows)]
        if go_on {
            if let Some(window) = self.window.as_mut() {
                window.show();
            }
        }
        go_on
    }

    async fn end(&mut self) {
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
        self.app.restart();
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
