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
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Error, Update, UpdaterExt};

use crate::{
    desktop, update,
    update_checks::{By, Checks, Choice, Item, EVERY},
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
}

impl Updates {
    fn checks(&self) -> MutexGuard<'_, Checks> {
        self.checks.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Whether this copy of the app updates itself. Not a development or test
/// build, whose configuration names no feed, and on Linux only one of the
/// packages a release has, installed as that package: a distribution's own
/// build is the distribution's to update, and the updater would put an
/// AppImage in the place of its program.
pub(crate) fn supported(app: &AppHandle) -> bool {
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
    if !supported(app) {
        return;
    }
    let every = told_to_test("DIRAC_TEST_UPDATE_EVERY_SECS")
        .and_then(|secs| secs.parse().ok())
        .map_or(EVERY, Duration::from_secs);
    app.manage(Updates {
        checks: Mutex::new(Checks::new(SystemTime::now(), every)),
        changed: tokio::sync::Notify::new(),
    });
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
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

/// The window is in use again: a look that came due while the computer
/// slept is made now, where nothing else said that it woke up.
pub(crate) fn in_use(app: &AppHandle) {
    if let Some(updates) = app.try_state::<Updates>() {
        updates.changed.notify_one();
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
        Choice::Restart => desktop::ask_to_restart(app),
        Choice::Nothing => {}
    }
}

/// What the item says now; `None` in an app that does not update itself.
pub(crate) fn item(app: &AppHandle) -> Option<Item> {
    Some(app.try_state::<Updates>()?.checks().item())
}

/// The item for Settings, where it is a button.
#[derive(Serialize, Clone)]
pub struct UpdatesItem {
    label: String,
    enabled: bool,
}

impl From<Item> for UpdatesItem {
    fn from(Item { label, enabled }: Item) -> Self {
        Self { label, enabled }
    }
}

#[tauri::command]
pub fn updates_item(app: AppHandle) -> Option<UpdatesItem> {
    item(&app).map(Into::into)
}

#[tauri::command]
pub fn updates_choose(app: AppHandle) {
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
        let _ = shown_in.emit(CHANGED_EVENT, UpdatesItem::from(item));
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
    let version = match &found {
        Ok(update) => Ok(update.as_ref().map(|update| update.version.as_str())),
        Err(_) => Err(()),
    };
    let chance = RandomState::new().build_hasher().finish() as f64 / u64::MAX as f64;
    if !change(app, |checks| {
        checks.looked(version, SystemTime::now(), chance)
    }) {
        return;
    }
    match found {
        Ok(Some(update)) => offer(app, update).await,
        Ok(None) => {
            let version = &app.package_info().version;
            let message = format!("You have the latest version, {version}.");
            tell(app, "Dirac is up to date", message, MessageDialogKind::Info).await;
            change(app, Checks::closed);
        }
        Err(error) => {
            tell(
                app,
                "Could not check for updates",
                reason(&error),
                MessageDialogKind::Warning,
            )
            .await;
            change(app, Checks::closed);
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

/// Asks whether to install the update, and does it.
async fn offer(app: &AppHandle, update: Update) {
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

    let dialog = app
        .dialog()
        .message(prompt)
        .title("Update Available")
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Install".to_string(),
            "Later".to_string(),
        ));
    // It may stay open for days.
    let install = tauri::async_runtime::spawn_blocking(move || dialog.blocking_show())
        .await
        .unwrap_or(false);
    if !install {
        change(app, Checks::closed);
        return;
    }

    change(app, Checks::download);
    // Downloaded and checked first; then submissions stop and a message
    // still being prepared is asked about, right before what closes the app
    // (see `update`).
    let mut steps = AppUpdate {
        app: app.clone(),
        update,
    };
    match update::install(&mut steps, cfg!(target_os = "windows")).await {
        Ok(update::Outcome::InstalledForNextStart) => change(app, Checks::installed),
        // The app ends.
        Ok(update::Outcome::Installing | update::Outcome::Restarted) => {}
        Ok(update::Outcome::Dropped) => change(app, Checks::closed),
        Err(error) => {
            eprintln!("failed to install the update: {error}");
            tell(
                app,
                "Could not install the update",
                reason(&error),
                MessageDialogKind::Warning,
            )
            .await;
            change(app, Checks::closed);
        }
    }
}

/// Shows an answer, and waits until it is closed.
async fn tell(app: &AppHandle, title: &str, message: String, kind: MessageDialogKind) {
    let dialog = app.dialog().message(message).title(title).kind(kind);
    let _ = tauri::async_runtime::spawn_blocking(move || dialog.blocking_show()).await;
}

/// Why it failed, for someone who does not read logs.
fn reason(error: &Error) -> String {
    let proxied = desktop::launch_proxy_for_native().is_some();
    match error {
        Error::Reqwest(error) if error.is_timeout() => "The server took too long to answer.",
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
        other => return other.to_string(),
    }
    .to_owned()
}

struct AppUpdate {
    app: AppHandle,
    update: Update,
}

impl update::Steps for AppUpdate {
    type Error = Error;

    async fn download(&mut self) -> Result<Vec<u8>, Self::Error> {
        // Checks the signature too.
        self.update.download(|_, _| {}, || {}).await
    }

    async fn hold_submissions(&mut self) -> Option<bool> {
        desktop::hold_submissions(&self.app).await
    }

    fn release_submissions(&mut self) {
        desktop::release_submissions(&self.app);
    }

    fn postponed(&mut self, outcome: &update::Outcome) {
        desktop::tell_update_postponed(
            &self.app,
            matches!(outcome, update::Outcome::InstalledForNextStart),
        );
    }

    fn confirm(&mut self) -> bool {
        desktop::confirm_losing_sends(&self.app, desktop::Leave::Restart)
    }

    fn install(&mut self, bytes: Vec<u8>) -> Result<(), Self::Error> {
        self.update.install(bytes)
    }

    fn restart(&mut self) {
        self.app.restart();
    }
}
