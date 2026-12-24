use crate::message_box::{self, Question};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Mutex, OnceLock, PoisonError,
    },
    time::{Duration, Instant},
};
use tauri::{
    menu::{
        CheckMenuItem, CheckMenuItemBuilder, Menu, MenuItem, MenuItemBuilder, PredefinedMenuItem,
    },
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Emitter, Manager, State, Url, WebviewUrl, WebviewWindowBuilder, Window,
    WindowEvent,
};

#[cfg(target_os = "linux")]
use crate::linux_notifications::LinuxNotifications as ShellNotifications;
#[cfg(target_os = "macos")]
use crate::mac_notifications::MacNotifications as ShellNotifications;
use crate::shell_notifications::{Click, Clicks};
use crate::updates;
#[cfg(windows)]
use crate::windows_notifications::WindowsNotifications as ShellNotifications;
use dirac_host_tauri::protocol::calls::RingRef;

const DESKTOP_SETTINGS_EVENT: &str = "desktop-settings-changed";
/// Tells the windows that an update is being installed (`true`), or that its
/// installation stopped (`false`).
const UPDATE_INSTALLING_EVENT: &str = "update-installing";
/// How long the installation waits for the main window to say it stopped
/// taking submissions. Without its answer the update is not installed now.
const UPDATE_BLOCK_WAIT: Duration = Duration::from_secs(3);
const DESKTOP_SETTINGS_FILE: &str = "desktop-settings.json";
pub const MAIN_WINDOW_LABEL: &str = "main";
const TRAY_ID: &str = "main";
const TRAY_TOGGLE_VISIBILITY_ID: &str = "tray-toggle-visibility";
const TRAY_CLOSE_TO_TRAY_ID: &str = "tray-close-to-tray";

/// The app is ending, and nothing holds that up any more.
pub fn mark_ending(app: &AppHandle) {
    if let Some(state) = app.try_state::<DesktopState>() {
        state.is_quitting.store(true, Ordering::SeqCst);
    }
}

/// Dirac was started again while this copy runs. Shows the window, and says
/// whether that start is served: not by a copy that is ending, whose window
/// goes or is gone. Not on the main thread on Linux and macOS.
pub fn take_second_start(app: &AppHandle) -> bool {
    // This copy is itself starting, and is about to show its window.
    let Some(state) = app.try_state::<DesktopState>() else {
        return true;
    };
    if state.is_quitting.load(Ordering::SeqCst) {
        return false;
    }
    if let Err(err) = surface_main_window(app) {
        eprintln!("failed to surface window from second instance: {err}");
    }
    // An answer from the window: by then the main thread has done what it
    // had to do before, such as closing it.
    main_window(app)
        .and_then(|window| window.is_visible())
        .is_ok()
        && main_window(app).is_ok()
        && !state.is_quitting.load(Ordering::SeqCst)
}

/// As the app ends, once its windows are gone: a launch from now on starts
/// a new copy rather than being handed to this one, which can no longer
/// show a window, and the tray icon goes with the windows.
pub fn let_go_as_the_app_ends(app: &AppHandle) {
    mark_ending(app);
    tauri_plugin_single_instance::destroy(app);
    let _ = app.remove_tray_by_id(TRAY_ID);
    #[cfg(windows)]
    crate::windows_notifications::clear(app);
    #[cfg(target_os = "linux")]
    crate::linux_notifications::clear(app);
    #[cfg(target_os = "macos")]
    crate::mac_notifications::clear();
}
const TRAY_DISABLE_PROXY_ID: &str = "tray-disable-proxy";
const TRAY_OPEN_IN_BROWSER_ID: &str = "tray-open-in-browser";
const TRAY_QUIT_ID: &str = "tray-quit";
/// The Quit of the app menu on macOS: ours, so that it asks as the tray's
/// Quit does.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const APP_QUIT_ID: &str = "app-quit";
const TRAY_SHOW_LABEL: &str = "Show";
const TRAY_HIDE_LABEL: &str = "Hide to Tray";
const PROMPT_HIDE_LABEL: &str = "Hide to Tray";
const PROMPT_QUIT_LABEL: &str = "Quit";
const PROMPT_QUIT_ANYWAY_LABEL: &str = "Quit anyway";
const PROMPT_RESTART_ANYWAY_LABEL: &str = "Restart anyway";
const PROMPT_CANCEL_LABEL: &str = "Cancel";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopSettings {
    close_to_tray_enabled: bool,
    close_warning_seen: bool,
    close_to_tray_toast_seen: bool,
    // HTTP/SOCKS5 proxy for all homeserver traffic. Applied at webview creation
    // (see main.rs), so edits only take effect after an app restart.
    #[serde(default)]
    proxy_url: Option<String>,
    // Disable Element Call entirely. Calls use WebRTC, which connects directly
    // and can reveal the real IP even with the proxy active; this gives
    // proxy users a way to rule that out. Enforced in the web layer.
    #[serde(default)]
    calls_disabled: bool,
}

impl Default for DesktopSettings {
    fn default() -> Self {
        Self {
            close_to_tray_enabled: true,
            close_warning_seen: false,
            close_to_tray_toast_seen: false,
            proxy_url: None,
            calls_disabled: false,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettingsPayload {
    close_to_tray_enabled: bool,
    tray_supported: bool,
    proxy_url: Option<String>,
    // The proxy the webview was actually created with. Native-layer HTTP
    // (plugin-http) must use this one — not the freshly saved proxy_url — so
    // that all traffic rides the same proxy until the restart.
    active_proxy_url: Option<String>,
    // The settings did not say at launch whether there is a proxy: the app is
    // offline ([`UNREAD_PROXY`]), and nothing may connect on its own, though
    // there is no active proxy to name.
    proxy_unread: bool,
    proxy_supported: bool,
    proxy_restart_required: bool,
    calls_disabled: bool,
}

impl DesktopSettingsPayload {
    fn from_settings(value: &DesktopSettings, state: &DesktopState) -> Self {
        Self {
            close_to_tray_enabled: value.close_to_tray_enabled,
            tray_supported: state.tray_supported(),
            proxy_url: proxy_to_show(value.proxy_url.as_deref()),
            active_proxy_url: proxy_to_show(state.launch_proxy_url.as_deref()),
            proxy_unread: state.launch_proxy_url.as_deref() == Some(UNREAD_PROXY),
            proxy_supported: state.proxy_supported,
            // Compare like with like: only a *valid* saved URL on a *supported*
            // OS is something a restart can actually apply. Anything else must
            // not report restart-required, or the UI shows a restart prompt
            // that restarting can never clear.
            proxy_restart_required: state.proxy_supported
                && validated_proxy_url(value) != state.launch_proxy_url,
            calls_disabled: value.calls_disabled,
        }
    }
}

pub struct DesktopState {
    settings: Mutex<DesktopSettings>,
    is_quitting: AtomicBool,
    close_prompt_open: AtomicBool,
    // Set by the web client while a message it is preparing would be lost by
    // quitting: one this device could not write down, or a file it is
    // uploading straight away.
    sends_in_hand: AtomicBool,
    // While an update is being installed: where the main window says that it
    // stopped taking submissions, and whether it is still preparing a
    // message that closing the app would lose.
    update_block_ack: Mutex<Option<mpsc::Sender<bool>>>,
    quit_prompt_open: AtomicBool,
    tray: Option<TrayState>,
    /// Whether the tray icon could be seen when last looked for: on Linux
    /// the desktop may show none (see `linux_tray`).
    tray_shown: AtomicBool,
    // The proxy the webview was actually created with; differs from the saved
    // setting after an edit, until the app restarts.
    launch_proxy_url: Option<String>,
    proxy_supported: bool,
}

struct TrayState {
    toggle_visibility_item: MenuItem<tauri::Wry>,
    close_to_tray_item: CheckMenuItem<tauri::Wry>,
    /// Only in an app that updates itself.
    update_item: Option<MenuItem<tauri::Wry>>,
}

impl DesktopState {
    fn tray_supported(&self) -> bool {
        self.tray.is_some() && self.tray_shown.load(Ordering::SeqCst)
    }
}

/// Looks whether the desktop shows the tray icon now, and tells the
/// settings when that changed: a panel or an extension comes and goes.
#[cfg(target_os = "linux")]
async fn look_for_tray(app: &AppHandle) {
    let shown = crate::linux_tray::shown().await;
    let state = app.state::<DesktopState>();
    if state.tray_shown.swap(shown, Ordering::SeqCst) == shown {
        return;
    }
    let settings = state.settings.lock().unwrap().clone();
    if let Err(err) = emit_desktop_settings(app, &settings) {
        eprintln!("failed to tell the settings about the tray: {err}");
    }
}

#[tauri::command]
pub fn get_desktop_settings(state: State<'_, DesktopState>) -> DesktopSettingsPayload {
    let settings = state.settings.lock().unwrap();
    DesktopSettingsPayload::from_settings(&settings, &state)
}

#[tauri::command]
pub fn set_proxy_url(
    app: AppHandle,
    state: State<'_, DesktopState>,
    url: Option<String>,
) -> Result<DesktopSettingsPayload, String> {
    let url = url.map(|u| u.trim().to_string()).filter(|u| !u.is_empty());
    if let Some(url) = &url {
        parse_proxy_url(url)?;
    }

    let settings = update_settings(&app, &state, |settings| {
        settings.proxy_url = url;
    })
    .map_err(|err| err.to_string())?;

    emit_desktop_settings(&app, &settings).map_err(|err| err.to_string())?;
    Ok(DesktopSettingsPayload::from_settings(&settings, &state))
}

#[tauri::command]
pub fn set_calls_disabled(
    app: AppHandle,
    state: State<'_, DesktopState>,
    disabled: bool,
) -> Result<DesktopSettingsPayload, String> {
    let settings = update_settings(&app, &state, |settings| {
        settings.calls_disabled = disabled;
    })
    .map_err(|err| err.to_string())?;
    #[cfg(target_os = "macos")]
    apply_screen_gate(&app, |_| {});

    emit_desktop_settings(&app, &settings).map_err(|err| err.to_string())?;
    Ok(DesktopSettingsPayload::from_settings(&settings, &state))
}

#[tauri::command]
pub fn restart_app(app: AppHandle) {
    ask_to_restart(&app);
}

/// Restarts the app, after asking when that would lose a message.
pub fn ask_to_restart(app: &AppHandle) {
    request_app_leave(app, &app.state::<DesktopState>(), Leave::Restart);
}

#[tauri::command]
pub fn set_close_to_tray_enabled(
    app: AppHandle,
    state: State<'_, DesktopState>,
    enabled: bool,
) -> Result<DesktopSettingsPayload, String> {
    set_close_to_tray_enabled_inner(&app, &state, enabled).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn set_sends_in_hand(state: tauri::State<'_, DesktopState>, pending: bool) {
    state.sends_in_hand.store(pending, Ordering::SeqCst);
}

/// The main window has stopped taking submissions for an update being
/// installed (see [`hold_submissions`]); `in_hand` says whether it is still
/// preparing a message that closing the app would lose.
#[tauri::command]
pub fn update_install_blocked(state: tauri::State<'_, DesktopState>, in_hand: bool) {
    let ack = state
        .update_block_ack
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    if let Some(ack) = ack.as_ref() {
        let _ = ack.send(in_hand);
    }
}

/// Stops the windows taking submissions while an update is installed, and
/// waits until the main window says it has, so that nothing submitted can
/// fall between the last question about a message being prepared and the
/// installer closing the app. Returns whether a message would be lost, as
/// the window knew it then; `None` when it did not answer in time, or the
/// windows could not be told.
pub async fn hold_submissions(app: &AppHandle) -> Option<bool> {
    let state = app.try_state::<DesktopState>()?;
    let (ack, acked) = mpsc::channel();
    *state
        .update_block_ack
        .lock()
        .unwrap_or_else(PoisonError::into_inner) = Some(ack);
    if let Err(err) = app.emit(UPDATE_INSTALLING_EVENT, true) {
        eprintln!("failed to stop the windows taking submissions: {err}");
        return None;
    }
    let answer =
        tauri::async_runtime::spawn_blocking(move || acked.recv_timeout(UPDATE_BLOCK_WAIT).ok())
            .await
            .ok()
            .flatten();
    if answer.is_none() {
        eprintln!("the main window did not say it stopped taking submissions");
    }
    answer
}

/// How often the hold is said again while it must last: the main window
/// lets submissions go after a minute without a word (`updateHold.ts`).
const HOLD_RENEWAL: Duration = Duration::from_secs(20);

/// Keeps the windows holding submissions, saying the hold again now and
/// then, until the value returned is dropped: for a question the person
/// takes their time over, and for the app's end before an installer.
pub fn keep_holding(app: &AppHandle) -> impl Drop {
    struct Renewal(tauri::async_runtime::JoinHandle<()>);
    impl Drop for Renewal {
        fn drop(&mut self) {
            self.0.abort();
        }
    }
    let app = app.clone();
    Renewal(tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(HOLD_RENEWAL).await;
            let _ = app.emit(UPDATE_INSTALLING_EVENT, true);
        }
    }))
}

/// Tells the person that an update is not installed now, for the main
/// window did not answer: on Windows it is offered again at the next start,
/// elsewhere it is installed and takes effect then.
pub fn tell_update_postponed(app: &AppHandle, installed: bool) {
    let message = if installed {
        "The update is installed. It takes effect the next time Dirac starts."
    } else {
        "Dirac could not get ready to install the update now. It is offered again the next time Dirac starts."
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let told = Question {
            title: "Update".to_owned(),
            message: message.to_owned(),
            warning: false,
            buttons: Vec::new(),
            update: false,
        };
        message_box::ask_user(&app, told).await;
    });
}

/// Lets the windows take submissions again: the update is not installed
/// after all.
pub fn release_submissions(app: &AppHandle) {
    if let Some(state) = app.try_state::<DesktopState>() {
        *state
            .update_block_ack
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = None;
    }
    if let Err(err) = app.emit(UPDATE_INSTALLING_EVENT, false) {
        eprintln!("failed to let the windows take submissions again: {err}");
    }
}

/// Whether Dirac shows notifications, and whether they say what a message
/// says (`content`), as the user's settings say; only the main window may say. The app shows its own notifications
/// (`linux_notifications`, `mac_notifications`, `windows_notifications`),
/// never the page's.
#[tauri::command]
pub async fn set_notification_settings(
    app: AppHandle,
    webview: tauri::Webview,
    enabled: bool,
    content: bool,
) -> Result<(), String> {
    from_main_window(&webview)?;
    #[cfg(target_os = "macos")]
    if enabled {
        crate::mac_notifications::ask();
    }
    let notifier = app.state::<std::sync::Arc<dirac_host_tauri::notifier::Notifier>>();
    let settings = dirac_host_tauri::notifier::Settings {
        enabled,
        content,
        ..notifier.settings()
    };
    notifier.set_settings(settings).await;
    Ok(())
}

/// Shows the notification for an event the backend announced to `account`
/// in `room_id`. The app writes it from what the backend announced, and only
/// while notifications are on, with the picture the page has for it.
#[tauri::command]
pub async fn show_notification(
    app: AppHandle,
    webview: tauri::Webview,
    account: String,
    room_id: String,
    event_id: String,
    picture: Option<NotificationPicture>,
) -> Result<(), String> {
    from_main_window(&webview)?;
    let output = app
        .state::<std::sync::Arc<ShellNotifications>>()
        .inner()
        .clone();
    let _picture = output.lay_by(&event_id, picture.map(TryInto::try_into).transpose()?);
    app.state::<std::sync::Arc<dirac_host_tauri::notifier::Notifier>>()
        .show_event(&account, &room_id, &event_id)
        .await
}

/// Puts a picture that came late into the notification for an event, if that
/// is still shown.
#[tauri::command]
pub async fn set_notification_picture(
    app: AppHandle,
    webview: tauri::Webview,
    account: String,
    room_id: String,
    event_id: String,
    picture: NotificationPicture,
) -> Result<(), String> {
    from_main_window(&webview)?;
    let key = dirac_host_tauri::notifier::Key::Room { account, room_id };
    app.state::<std::sync::Arc<ShellNotifications>>()
        .set_picture(key, &event_id, picture.try_into()?)
        .await
}

/// A notification's picture as the page sends it: its pixels row by row,
/// four bytes each, in base64.
#[derive(Debug, Deserialize)]
pub struct NotificationPicture {
    pub width: u32,
    pub height: u32,
    pub rgba: String,
}

/// Shows how many invitations `account` has.
#[tauri::command]
pub async fn show_invite_notification(
    app: AppHandle,
    webview: tauri::Webview,
    account: String,
) -> Result<(), String> {
    from_main_window(&webview)?;
    app.state::<std::sync::Arc<dirac_host_tauri::notifier::Notifier>>()
        .show_invites(&account)
        .await
}

/// Shows the verification request another device of `account` sent.
#[tauri::command]
pub async fn show_sign_in_notification(
    app: AppHandle,
    webview: tauri::Webview,
    account: String,
) -> Result<(), String> {
    from_main_window(&webview)?;
    app.state::<std::sync::Arc<dirac_host_tauri::notifier::Notifier>>()
        .show_sign_in(&account)
        .await
}

/// Shows that a call rings `account`; `title` says who calls, and where.
#[tauri::command]
pub async fn show_call_notification(
    app: AppHandle,
    webview: tauri::Webview,
    account: String,
    ring: RingRef,
    title: String,
) -> Result<(), String> {
    from_main_window(&webview)?;
    app.state::<std::sync::Arc<dirac_host_tauri::notifier::Notifier>>()
        .show_call(&account, &ring, &title)
        .await
}

/// The page stopped ringing for `ring`: its notification goes.
#[tauri::command]
pub async fn hide_call_notification(
    app: AppHandle,
    webview: tauri::Webview,
    account: String,
    ring: RingRef,
) -> Result<(), String> {
    from_main_window(&webview)?;
    app.state::<std::sync::Arc<dirac_host_tauri::notifier::Notifier>>()
        .hide_call(&account, &ring)
        .await;
    Ok(())
}

/// The click on a notification that no page said it opened, for a page that
/// follows them (`CLICKED_EVENT`) from now on.
#[tauri::command]
pub fn notification_click_waiting(
    webview: tauri::Webview,
    clicks: State<'_, Clicks>,
) -> Result<Option<Click>, String> {
    from_main_window(&webview)?;
    Ok(clicks.waiting())
}

/// The page opened the click `id`, and stays.
#[tauri::command]
pub fn notification_click_opened(
    webview: tauri::Webview,
    clicks: State<'_, Clicks>,
    id: u32,
) -> Result<(), String> {
    from_main_window(&webview)?;
    clicks.opened(id);
    Ok(())
}

/// Whether the system lets the app show its own notifications, named as the
/// web's Permissions API does. macOS asks the user, Windows has a switch for
/// each app, and Linux has neither.
#[tauri::command]
#[cfg_attr(not(windows), allow(unused_variables))]
pub async fn notification_permission(
    app: AppHandle,
    webview: tauri::Webview,
) -> Result<&'static str, String> {
    from_main_window(&webview)?;
    notifications_permitted(&app).await
}

/// Whether the system lets the app show its notifications, as Settings shows
/// it in the app's window and in its browser tabs.
#[cfg_attr(not(windows), allow(unused_variables))]
async fn notifications_permitted(app: &AppHandle) -> Result<&'static str, String> {
    #[cfg(target_os = "macos")]
    {
        crate::mac_notifications::permission()
            .await
            .map(|permission| permission.name())
    }
    #[cfg(windows)]
    {
        crate::windows_notifications::permission(
            crate::windows_notifications::app_id(app).to_owned(),
        )
        .await
    }
    #[cfg(target_os = "linux")]
    {
        Ok("granted")
    }
}

fn from_main_window(webview: &tauri::Webview) -> Result<(), String> {
    if webview.label() == MAIN_WINDOW_LABEL {
        Ok(())
    } else {
        Err("only Dirac's own window asks for notifications".to_owned())
    }
}

/// The app in browser tabs (`dirac_host_tauri::browser`), for Settings.
#[tauri::command]
pub fn browser_tabs_status(app: AppHandle) -> dirac_host_tauri::browser::BrowserTabsStatus {
    dirac_host_tauri::browser::status(&app)
}

/// Open in Browser, from Settings, and from the question about HTTPS with
/// its answer.
#[tauri::command]
pub async fn browser_tabs_open(
    app: AppHandle,
    https: Option<bool>,
) -> Result<dirac_host_tauri::browser::Opened, String> {
    dirac_host_tauri::browser::open(&app, https).await
}

/// Has the system trust the browser tabs' certificate, from Settings.
#[tauri::command]
pub async fn browser_tabs_use_https(app: AppHandle) -> Result<(), String> {
    dirac_host_tauri::browser::use_https(&app).await
}

/// What an uninstaller runs the app with (`windows/hooks.nsh`,
/// `linux/before-remove.sh`) to have the system forget the certificate of
/// the browser tabs, which only the app knows how to do.
pub const REMOVE_CERTIFICATE: &str = "--remove-browser-certificate";

/// What [`REMOVE_CERTIFICATE`] does, before there is an `AppHandle`: the
/// folder is Tauri's `app_data_dir` (`data_dir()/{identifier}`).
pub fn remove_browser_certificate(config: &tauri::Config) {
    if let Some(data) = dirs::data_dir() {
        dirac_host_tauri::browser::remove_certificate(&data.join(&config.identifier));
    }
}

/// Turns the browser tabs on or off (off signs every browser out).
#[tauri::command]
pub async fn browser_tabs_set_enabled(app: AppHandle, enabled: bool) -> Result<(), String> {
    dirac_host_tauri::browser::set_enabled(&app, enabled).await
}

#[tauri::command]
pub fn set_unread_badge(app: AppHandle, unread: bool, ping: u32) -> Result<(), String> {
    apply_unread_badge(&app, unread, ping).map_err(|err| err.to_string())
}

/// Has the app answer its browser tabs' Settings as it answers its window's
/// (`dirac_host_tauri::browser::tab_command`): a tab is one more window of
/// the app, so each command here is the window's own, with the same
/// arguments and answer. Notifications are the app's, and a tab changes them
/// through the settings it shares with the window, which then tells the app.
fn answer_tabs(app: &AppHandle) {
    use dirac_host_tauri::browser::tab_command;
    use serde_json::{to_value, Value};

    fn argument<T: serde::de::DeserializeOwned>(arguments: &Value, name: &str) -> Result<T, String> {
        serde_json::from_value(arguments.get(name).cloned().unwrap_or(Value::Null))
            .map_err(|err| format!("{name}: {err}"))
    }
    fn answer<T: Serialize>(value: T) -> Result<Value, String> {
        to_value(value).map_err(|err| err.to_string())
    }

    tab_command(app, "get_desktop_settings", |app, _| async move {
        answer(get_desktop_settings(app.state()))
    });
    tab_command(app, "set_close_to_tray_enabled", |app, arguments| async move {
        let enabled = argument(&arguments, "enabled")?;
        answer(set_close_to_tray_enabled(app.clone(), app.state(), enabled)?)
    });
    tab_command(app, "set_proxy_url", |app, arguments| async move {
        let url = argument(&arguments, "url")?;
        answer(set_proxy_url(app.clone(), app.state(), url)?)
    });
    tab_command(app, "set_calls_disabled", |app, arguments| async move {
        let disabled = argument(&arguments, "disabled")?;
        answer(set_calls_disabled(app.clone(), app.state(), disabled)?)
    });
    tab_command(app, "restart_app", |app, _| async move {
        // Asking may show a question and wait for it: on the main thread.
        let asking = app.clone();
        app.run_on_main_thread(move || restart_app(asking))
            .map_err(|err| err.to_string())?;
        Ok(Value::Null)
    });
    tab_command(app, "browser_tabs_status", |app, _| async move {
        answer(browser_tabs_status(app))
    });
    tab_command(app, "browser_tabs_open", |app, arguments| async move {
        let https = argument(&arguments, "https")?;
        answer(browser_tabs_open(app, https).await?)
    });
    tab_command(app, "browser_tabs_use_https", |app, _| async move {
        answer(browser_tabs_use_https(app).await?)
    });
    tab_command(app, "browser_tabs_set_enabled", |app, arguments| async move {
        let enabled = argument(&arguments, "enabled")?;
        answer(browser_tabs_set_enabled(app, enabled).await?)
    });
    tab_command(app, "plugin:app|version", |app, _| async move {
        answer(app.package_info().version.to_string())
    });
    // The app's private window, which uses its proxy: a tab opens it on this
    // computer as the window does.
    tab_command(app, "sso_in_app", |app, arguments| async move {
        let url = argument(&arguments, "url")?;
        let back = argument(&arguments, "back")?;
        answer(sso_in_app(app, url, back).await?)
    });
    tab_command(app, "page_in_app", |app, arguments| async move {
        let url = argument(&arguments, "url")?;
        answer(page_in_app(app, url).await?)
    });
    tab_command(app, "notification_permission", |app, _| async move {
        answer(notifications_permitted(&app).await?)
    });
    tab_command(app, "updates_item", |app, _| async move {
        answer(updates::updates_item(app))
    });
    tab_command(app, "updates_choose", |app, _| async move {
        let choosing = app.clone();
        app.run_on_main_thread(move || updates::updates_choose(choosing))
            .map_err(|err| err.to_string())?;
        Ok(Value::Null)
    });
}

pub fn setup(app: &mut App) -> tauri::Result<()> {
    let app_handle = app.handle().clone();
    let settings = load_settings(&app_handle)?;
    let tray = setup_tray(app, &app_handle, settings.close_to_tray_enabled);

    // Resolved once in main.rs before the app was built (the webview proxy has
    // to be in the window config prior to build) and read back here, so the
    // reported active proxy can never diverge from what the webview got.
    let launch_proxy_url = LAUNCH_PROXY_URL.get().cloned().flatten();

    // resolve_launch_proxy has no AppHandle, so it mirrors Tauri's
    // app_config_dir as config_dir()/{identifier}. If Tauri's resolution ever
    // changes, the launch proxy silently reads a nonexistent file and the app
    // connects directly while the UI shows the proxy as saved — make that
    // divergence loud instead.
    if let Ok(dir) = app_handle.path().app_config_dir() {
        let mirrored = dirs::config_dir().map(|d| d.join(&app_handle.config().identifier));
        if mirrored.as_deref() != Some(dir.as_path()) {
            eprintln!(
                "desktop-settings path mismatch: launch proxy reads {mirrored:?} but settings live in {dir:?}"
            );
        }
    }

    app.manage(DesktopState {
        settings: Mutex::new(settings),
        is_quitting: AtomicBool::new(false),
        close_prompt_open: AtomicBool::new(false),
        sends_in_hand: AtomicBool::new(false),
        update_block_ack: Mutex::new(None),
        quit_prompt_open: AtomicBool::new(false),
        tray,
        tray_shown: AtomicBool::new(true),
        launch_proxy_url,
        proxy_supported: webview_proxy_supported(),
    });
    answer_tabs(&app_handle);
    #[cfg(target_os = "macos")]
    crate::mac_quit::ask_first(&app_handle);
    #[cfg(target_os = "linux")]
    {
        leave_when_told(&app_handle);
        crate::linux_tray::prepare();
        let app = app_handle.clone();
        tauri::async_runtime::spawn(async move { look_for_tray(&app).await });
    }

    if let Err(err) = update_tray_toggle_visibility_label(&app_handle, true) {
        eprintln!("failed to set initial tray label: {err}");
    }

    if let Some(main) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        enable_media(&main);
        #[cfg(not(target_os = "macos"))]
        reload_when_page_ends(&main);
    }

    app.manage(Clicks::default());
    #[cfg(target_os = "linux")]
    crate::linux_notifications::start(&app_handle);
    #[cfg(target_os = "macos")]
    crate::mac_notifications::start(&app_handle);
    #[cfg(windows)]
    crate::windows_notifications::start(&app_handle);
    ask_about_unread_proxy(&app_handle);

    Ok(())
}

/// When the page's process ended on its own (a crash, or its memory limit)
/// lately. The window would stay blank until the app is restarted, and the
/// page, which asks for the notifications, would ask for none: it is loaded
/// again. The address keeps the room that was open, and drafts are in the
/// page's storage. A page that ends again soon after is loaded again after a
/// growing pause, so one that cannot start does not spin.
#[derive(Default)]
struct PageEnds(Vec<Instant>);

impl PageEnds {
    /// The page's process ended `now`: how long to wait before the page is
    /// loaded again.
    fn pause(&mut self, now: Instant) -> Duration {
        self.0
            .retain(|at| now.duration_since(*at) < Duration::from_secs(120));
        self.0.push(now);
        Duration::from_secs(match self.0.len() {
            1 => 0,
            2 => 2,
            3 => 10,
            _ => 30,
        })
    }
}

/// Loads the page again when WebKitGTK's page process ends on its own (see
/// [`PageEnds`]; elsewhere `web_content_gone` does).
#[cfg(target_os = "linux")]
fn reload_when_page_ends(window: &tauri::WebviewWindow) {
    let page = window.as_ref().clone();
    if let Err(err) = window.with_webview(move |webview| {
        use std::cell::RefCell;
        use webkit2gtk::{WebProcessTerminationReason, WebViewExt};
        let ends = RefCell::new(PageEnds::default());
        webview
            .inner()
            .connect_web_process_terminated(move |view, reason| {
                if reason == WebProcessTerminationReason::TerminatedByApi {
                    return;
                }
                forget_page(&page);
                let pause = ends.borrow_mut().pause(Instant::now());
                eprintln!("the page's process ended ({reason:?}); loading the page again");
                let view = view.clone();
                webkit2gtk::glib::timeout_add_local_once(pause, move || view.reload());
            });
    }) {
        eprintln!("failed to watch the page's process: {err}");
    }
}

/// Loads the page again when WebView2's process of the page ended.
#[cfg(windows)]
fn reload_when_page_ends(window: &tauri::WebviewWindow) {
    let page = window.as_ref().clone();
    let followed = window.with_webview(move |webview| {
        let followed = unsafe { webview.controller().CoreWebView2() }
            .and_then(|core| crate::webview2_ends::follow(&core, move || web_content_gone(&page)));
        if let Err(err) = followed {
            eprintln!("failed to watch the page's process: {err}");
        }
    });
    if let Err(err) = followed {
        eprintln!("failed to watch the page's process: {err}");
    }
}

/// Lets the main window's pages capture media at all. WebKitGTK ships with
/// media capture and WebRTC off; calls need both. WebView2 and WKWebView
/// have them on.
fn enable_media(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "linux")]
    if let Err(err) = window.with_webview(|webview| {
        use webkit2gtk::{
            CacheModel, MemoryPressureSettings, SettingsExt, WebContextExt, WebViewExt,
            WebsiteDataManager,
        };
        let inner = webview.inner();
        if let Some(context) = inner.context() {
            context.set_cache_model(CacheModel::DocumentViewer);
        }
        // Bound WebKit's network-process memory pressure thresholds without
        // ever killing the process (`kill_threshold = 0.0`).
        let mut pressure = MemoryPressureSettings::new();
        pressure.set_memory_limit(384);
        pressure.set_strict_threshold(0.85);
        pressure.set_conservative_threshold(0.65);
        pressure.set_poll_interval(15.0);
        pressure.set_kill_threshold(0.0);
        WebsiteDataManager::set_memory_pressure_settings(&mut pressure);

        let Some(settings) = inner.settings() else {
            return;
        };
        settings.set_enable_media_stream(true);
        settings.set_enable_webrtc(true);
        settings.set_enable_page_cache(false);
        settings.set_enable_offline_web_application_cache(false);
        settings.set_enable_dns_prefetching(false);
        // The desktop suite has no camera or microphone: WebKit's own fake
        // ones stand in, in debug builds only.
        #[cfg(debug_assertions)]
        if std::env::var_os("DIRAC_TEST_MOCK_MEDIA").is_some() {
            settings.set_enable_mock_capture_devices(true);
        }
    }) {
        eprintln!("failed to enable media capture: {err}");
    }
    // WebView2 stores no answer, gives nothing to a frame of another origin,
    // and starts no screen capture the app has not allowed (see
    // webview2_capture). The window opens the app once that is set up; if
    // any of it could not be, nothing is ever captured.
    #[cfg(windows)]
    {
        let page = window.as_ref().clone();
        let app = page.clone();
        let opener = window.clone();
        let open = move |ok: bool| {
            if !ok {
                eprintln!("capture is off: its rules could not be set up in WebView2");
                crate::media_permission::make_unavailable();
            }
            let address = crate::media_permission::app_origin(opener.as_ref());
            if let Err(err) = opener.navigate(address) {
                eprintln!("failed to open the app: {err}");
            }
        };
        let fallback = open.clone();
        if let Err(err) = window.with_webview(move |webview| {
            let is_app =
                move |address: &str| crate::media_permission::is_app_address(&app, address);
            let screen = move || {
                let calls_disabled = page
                    .try_state::<DesktopState>()
                    .map(|state| {
                        state
                            .settings
                            .lock()
                            .map(|s| s.calls_disabled)
                            .unwrap_or(true)
                    })
                    .unwrap_or(true);
                matches!(
                    crate::media_permission::answer(
                        &page,
                        tauri::webview::PermissionKind::DisplayCapture,
                        calls_disabled,
                    ),
                    tauri::webview::PermissionResponse::Allow
                )
            };
            match unsafe { webview.controller().CoreWebView2() } {
                Ok(core) => crate::webview2_capture::guard(&core, is_app, screen, open),
                Err(err) => {
                    eprintln!("failed to guard media capture: {err}");
                    open(false);
                }
            }
        }) {
            eprintln!("failed to guard media capture: {err}");
            fallback(false);
        }
    }
    // WKWebView: screen capture off, and kept to a call's frame from then on
    // (see `wkwebview_capture`), or off for good.
    #[cfg(target_os = "macos")]
    {
        let attached = window.with_webview(|webview| {
            // SAFETY: Wry's WKWebView of the main window, on the main thread,
            // where `with_webview` runs.
            if let Err(why) = unsafe { crate::wkwebview_capture::install(webview.inner()) } {
                eprintln!("no screen sharing in calls: {why}");
            }
        });
        if let Err(err) = attached {
            eprintln!("no screen sharing in calls: {err}");
        }
    }
    #[cfg(not(any(target_os = "linux", windows, target_os = "macos")))]
    let _ = window;
}

/// Whether calls are disabled in the desktop settings (or cannot be read).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn calls_disabled<R: tauri::Runtime>(manager: &impl Manager<R>) -> bool {
    manager
        .try_state::<DesktopState>()
        .map(|state| {
            state
                .settings
                .lock()
                .map(|s| s.calls_disabled)
                .unwrap_or(true)
        })
        .unwrap_or(true)
}

/// The main window's call entries whose frame has not loaded yet (macOS):
/// while there is one, the documents its page makes get `getDisplayMedia`.
#[cfg(target_os = "macos")]
static CALL_FRAMES_LOADING: Mutex<Vec<u64>> = Mutex::new(Vec::new());

/// Brings WebKit's side of screen capture in the main window in line with
/// its entries and the settings (see `wkwebview_capture`), then calls `done`
/// with whether a call's frame may capture the screen now.
#[cfg(target_os = "macos")]
fn apply_screen_gate<R: tauri::Runtime>(
    manager: &impl Manager<R>,
    done: impl FnOnce(bool) + Send + 'static,
) {
    let Some(main) = manager.get_webview_window(MAIN_WINDOW_LABEL) else {
        crate::wkwebview_capture::set_open(false);
        done(false);
        return;
    };
    let app = manager.app_handle().clone();
    // Decided on the main thread, where WebKit asks the delegate and the
    // preference is set, from the entries as they are then: a decision taken
    // earlier on another thread could be older than a page load that came
    // between.
    let applied = main.with_webview(move |webview| {
        let open = crate::wkwebview_capture::installed()
            && crate::media_permission::has_call(MAIN_WINDOW_LABEL)
            && !calls_disabled(&app);
        let loading = !CALL_FRAMES_LOADING
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_empty();
        if !crate::wkwebview_capture::installed() {
            crate::wkwebview_capture::set_open(false);
            done(false);
            return;
        }
        // SAFETY: Wry's WKWebView of the main window, on the main thread.
        match unsafe {
            crate::wkwebview_capture::set_screen_capture(webview.inner(), open && loading)
        } {
            Ok(()) => {
                crate::wkwebview_capture::set_open(open);
                done(open);
            }
            Err(why) => {
                eprintln!("screen capture could not follow the call: {why}");
                crate::wkwebview_capture::set_open(false);
                done(false);
            }
        }
    });
    if let Err(err) = applied {
        eprintln!("screen capture could not follow the call: {err}");
        crate::wkwebview_capture::set_open(false);
    }
}

/// A call frame took the entry `grant` and is about to load (macOS): until
/// it has, the main window's new documents get `getDisplayMedia`. Resolves,
/// once that is so, to whether the frame may capture the screen.
#[cfg(target_os = "macos")]
pub async fn call_frame_loading<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
    grant: u64,
) -> bool {
    if webview.label() != MAIN_WINDOW_LABEL {
        return false;
    }
    CALL_FRAMES_LOADING
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .push(grant);
    let (done, applied) = tauri::async_runtime::channel::<bool>(1);
    apply_screen_gate(webview, move |screen| {
        let _ = done.try_send(screen);
    });
    let mut applied = applied;
    applied.recv().await.unwrap_or(false)
}

/// The call frame of the entry `grant` loaded, or the entry ended (macOS).
#[cfg(target_os = "macos")]
pub fn call_frame_settled<R: tauri::Runtime>(webview: &tauri::Webview<R>, grant: u64) {
    if webview.label() != MAIN_WINDOW_LABEL {
        return;
    }
    CALL_FRAMES_LOADING
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .retain(|loading| *loading != grant);
    apply_screen_gate(webview, |_| {});
}

/// Answers the main window's requests for the microphone, the camera and the
/// screen (see `media_permission`): allowed to the app's own page while it
/// has a call open, unless calls are disabled in the desktop settings, and
/// the camera while the QR scanner is open; refused otherwise. The system
/// still asks once for the microphone and camera on macOS. Every other
/// window's requests go the webview's own way.
pub fn permission_request<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    kind: tauri::webview::PermissionKind,
) -> tauri::webview::PermissionResponse {
    if webview.label() != MAIN_WINDOW_LABEL {
        return tauri::webview::PermissionResponse::Default;
    }
    let calls_disabled = webview
        .try_state::<DesktopState>()
        .map(|state| {
            state
                .settings
                .lock()
                .map(|s| s.calls_disabled)
                .unwrap_or(true)
        })
        .unwrap_or(true);
    crate::media_permission::answer(&webview, kind, calls_disabled)
}

/// The main window starts to load a page: the grants of the page before end
/// (see `media_permission`).
pub fn page_load<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
    payload: &tauri::webview::PageLoadPayload<'_>,
) {
    if payload.event() == tauri::webview::PageLoadEvent::Started {
        crate::media_permission::page_started(webview.label());
        forget_page(webview);
        #[cfg(target_os = "macos")]
        page_gone(webview);
    }
    // The page's own `navigator.mediaDevices` is made now, while screen
    // capture is off, so that it never has `getDisplayMedia` (see
    // `wkwebview_capture`).
    #[cfg(target_os = "macos")]
    if payload.event() == tauri::webview::PageLoadEvent::Finished
        && webview.label() == MAIN_WINDOW_LABEL
    {
        let _ = webview.eval("void navigator.mediaDevices");
    }
    // Tells the update window (if one is waiting on this start) that the
    // app's own page is up, not the initial `about:blank`.
    #[cfg(windows)]
    if payload.event() == tauri::webview::PageLoadEvent::Finished
        && webview.label() == MAIN_WINDOW_LABEL
        && crate::media_permission::is_app_address(webview, payload.url().as_str())
    {
        // The update it waits for is not of a copy from a store.
        if crate::store::store().is_none() {
            crate::update_window::signal_started();
        }
    }
}

/// The main window's page went, and with it what it was preparing to send:
/// quitting loses nothing more, and asks nothing. The next page tells of its
/// own.
fn forget_page<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    if webview.label() != MAIN_WINDOW_LABEL {
        return;
    }
    if let Some(state) = webview.try_state::<DesktopState>() {
        state.sends_in_hand.store(false, Ordering::SeqCst);
    }
}

/// The main window's page went: so did its call frames (macOS).
#[cfg(target_os = "macos")]
fn page_gone<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    if webview.label() != MAIN_WINDOW_LABEL {
        return;
    }
    CALL_FRAMES_LOADING
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clear();
    apply_screen_gate(webview, |_| {});
}

/// A window's page is gone with its process (macOS and Windows): its grants
/// end with it, and it is loaded again (see [`PageEnds`]). On macOS Tauri
/// does that only for an app that does not ask to be told; on Windows nothing
/// does.
#[cfg(not(target_os = "linux"))]
pub fn web_content_gone<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    static ENDS: Mutex<PageEnds> = Mutex::new(PageEnds(Vec::new()));
    crate::media_permission::page_started(webview.label());
    forget_page(webview);
    #[cfg(target_os = "macos")]
    page_gone(webview);
    let pause = ENDS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .pause(Instant::now());
    eprintln!("the page's process ended; loading the page again");
    let webview = webview.clone();
    // Not here, where the webview is still telling of the end.
    std::thread::spawn(move || {
        std::thread::sleep(pause);
        if let Err(err) = webview.reload() {
            eprintln!("the page could not be loaded again: {err}");
        }
    });
}

/// Whether the main window's page would be given `kind` (`microphone`,
/// `camera` or `screen`) if it asked now. For the desktop suite: WebKitGTK
/// gives its fake capture devices without asking the app. Only in a debug
/// build.
#[tauri::command]
pub fn capture_answer<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    kind: String,
) -> Result<bool, String> {
    if !cfg!(debug_assertions) {
        return Err("only in a debug build".to_owned());
    }
    let kind = match kind.as_str() {
        "microphone" => tauri::webview::PermissionKind::Microphone,
        "camera" => tauri::webview::PermissionKind::Camera,
        "screen" => tauri::webview::PermissionKind::DisplayCapture,
        _ => return Err(format!("not a capture: {kind}")),
    };
    Ok(matches!(
        permission_request(webview, kind),
        tauri::webview::PermissionResponse::Allow
    ))
}

pub fn handle_menu_event(app: &AppHandle, event: tauri::menu::MenuEvent) {
    let Some(state) = app.try_state::<DesktopState>() else {
        return;
    };

    if event.id() == TRAY_TOGGLE_VISIBILITY_ID {
        if let Err(err) = handle_toggle_visibility(app) {
            eprintln!("failed to toggle window visibility from tray: {err}");
        }
        return;
    }

    if event.id() == TRAY_CLOSE_TO_TRAY_ID {
        let Some(tray) = &state.tray else {
            return;
        };

        let checked = match tray.close_to_tray_item.is_checked() {
            Ok(value) => value,
            Err(err) => {
                eprintln!("failed to read close-to-tray state from tray menu: {err}");
                return;
            }
        };

        if let Err(err) = set_close_to_tray_enabled_inner(app, &state, checked) {
            eprintln!("failed to update close-to-tray setting from tray menu: {err}");
            // The click set the mark already.
            let kept = state.settings.lock().unwrap().close_to_tray_enabled;
            let _ = tray.close_to_tray_item.set_checked(kept);
        }
        return;
    }

    if event.id() == TRAY_OPEN_IN_BROWSER_ID {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            match dirac_host_tauri::browser::open(&app, None).await {
                Ok(dirac_host_tauri::browser::Opened::Browser) => {}
                // The window asks about HTTPS first.
                Ok(dirac_host_tauri::browser::Opened::Question) => {
                    let _ = show_main_window(&app);
                }
                Err(err) => {
                    eprintln!("failed to open Dirac in the browser from the tray: {err}");
                    let _ = show_main_window(&app);
                    let _ = app.emit(dirac_host_tauri::browser::FAILED_EVENT, err);
                }
            }
        });
        return;
    }

    if event.id() == updates::ITEM_ID {
        updates::choose(app);
        return;
    }

    if event.id() == TRAY_DISABLE_PROXY_ID {
        if let Err(err) = disable_proxy_and_restart(app, &state) {
            eprintln!("failed to disable proxy from tray menu: {err}");
        }
        return;
    }

    if event.id() == TRAY_QUIT_ID || event.id() == APP_QUIT_ID {
        request_app_leave(app, &state, Leave::Quit);
    }
}

// Recovery for a proxy that does not work: the app reaches no homeserver
// through it, and the settings page that could clear it may be out of reach
// (behind a sign-in or a session that cannot load). Native-side, so it works
// whatever the window shows.
fn disable_proxy_and_restart(app: &AppHandle, state: &DesktopState) -> tauri::Result<()> {
    update_settings(app, state, |settings| {
        settings.proxy_url = None;
    })?;
    request_app_leave(app, state, Leave::Restart);
    Ok(())
}

pub fn handle_tray_icon_event(app: &AppHandle, event: TrayIconEvent) {
    match event {
        TrayIconEvent::Click {
            id,
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        } if id.as_ref() == TRAY_ID => {
            if let Err(err) = surface_main_window(app) {
                eprintln!("failed to surface main window from tray click: {err}");
            }
        }
        TrayIconEvent::DoubleClick {
            id,
            button: MouseButton::Left,
            ..
        } if id.as_ref() == TRAY_ID => {
            if let Err(err) = surface_main_window(app) {
                eprintln!("failed to surface main window from tray double click: {err}");
            }
        }
        _ => {}
    }
}

pub fn handle_window_event(window: &Window, event: &WindowEvent) {
    if window.label() != MAIN_WINDOW_LABEL {
        return;
    }

    // The tray's mark is drawn for the taskbar's light or dark ground.
    #[cfg(target_os = "windows")]
    if let WindowEvent::ThemeChanged(_) = event {
        let (unread, ping) = *SHOWN_BADGE.lock().unwrap();
        if let Err(err) = apply_unread_badge(window.app_handle(), unread, ping) {
            eprintln!("failed to redraw the tray icon: {err}");
        }
    }

    if let WindowEvent::Focused(true) = event {
        updates::in_use(window.app_handle());
        #[cfg(target_os = "linux")]
        if window.try_state::<DesktopState>().is_some() {
            let app = window.app_handle().clone();
            tauri::async_runtime::spawn(async move { look_for_tray(&app).await });
        }
    }
    if let WindowEvent::Resized(_) = event {
        updates::window_back(window.app_handle());
    }

    let Some(state) = window.app_handle().try_state::<DesktopState>() else {
        return;
    };

    if state.is_quitting.load(Ordering::SeqCst) {
        return;
    }

    if let WindowEvent::CloseRequested { api, .. } = event {
        api.prevent_close();
        let app = window.app_handle();
        #[cfg(not(target_os = "linux"))]
        close_main_window(app, &state);
        // Looked for at every close: hidden to a tray nobody sees, the
        // window would have no way back.
        #[cfg(target_os = "linux")]
        {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                look_for_tray(&app).await;
                let state = app.state::<DesktopState>();
                if !state.is_quitting.load(Ordering::SeqCst) {
                    close_main_window(&app, &state);
                }
            });
        }
    }
}

/// The user closed the main window: it goes to the tray, or the app quits.
fn close_main_window(app: &AppHandle, state: &DesktopState) {
    let close_to_tray_enabled = state.tray_supported() && {
        let settings = state.settings.lock().unwrap();
        settings.close_to_tray_enabled
    };

    if !close_to_tray_enabled {
        request_app_leave(app, state, Leave::Quit);
        return;
    }

    let warning_seen = {
        let settings = state.settings.lock().unwrap();
        settings.close_warning_seen
    };

    if warning_seen {
        if let Err(err) = hide_main_window(app, state) {
            eprintln!("failed to hide main window: {err}");
        }
        return;
    }

    if state
        .close_prompt_open
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let question = Question {
            title: "Keep Dirac running in the background?".to_owned(),
            message: "Closing the window will keep Dirac running in the tray so you can reopen it quickly. You can change this later in Desktop settings.".to_owned(),
            warning: false,
            buttons: [PROMPT_HIDE_LABEL, PROMPT_QUIT_LABEL, PROMPT_CANCEL_LABEL]
                .map(str::to_owned)
                .to_vec(),
            update: false,
        };
        let result = message_box::ask_user(&app, question).await;

        let Some(state) = app.try_state::<DesktopState>() else {
            return;
        };

        state.close_prompt_open.store(false, Ordering::SeqCst);

        match result {
            Some(0) => {
                mark_close_warning_seen(&app, &state);

                if let Err(err) = hide_main_window(&app, &state) {
                    eprintln!("failed to hide main window after close prompt: {err}");
                }
            }
            Some(1) => {
                mark_close_warning_seen(&app, &state);
                request_app_leave(&app, &state, Leave::Quit);
            }
            _ => {}
        }
    });
}

fn handle_toggle_visibility(app: &AppHandle) -> tauri::Result<()> {
    let window = main_window(app)?;

    if window.is_visible()? {
        let state = app.state::<DesktopState>();
        hide_main_window(app, &state)
    } else {
        show_main_window(app)
    }
}

/// Quitting, or restarting (a new proxy, an installed update).
#[derive(Clone, Copy)]
pub enum Leave {
    Quit,
    Restart,
}

/// Quits or restarts, after asking when that would lose a message the web
/// client is still preparing.
fn request_app_leave(app: &AppHandle, state: &DesktopState, leave: Leave) {
    if !state.sends_in_hand.load(Ordering::SeqCst) {
        leave_app(app, state, leave);
        return;
    }
    if state
        .quit_prompt_open
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let confirmed = confirm_losing_sends(&app, leave).await;
        let Some(state) = app.try_state::<DesktopState>() else {
            return;
        };
        state.quit_prompt_open.store(false, Ordering::SeqCst);
        if confirmed {
            leave_app(&app, &state, leave);
        }
    });
}

/// For an exit the app did not ask for itself (on macOS, the event loop
/// ending without a code, a Quit from the Dock or the end of the session,
/// see `mac_quit`): when it would lose a message the web client is still
/// preparing, asks as a Quit does, and says to hold the exit.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn hold_exit_request(app: &AppHandle) -> bool {
    let Some(state) = app.try_state::<DesktopState>() else {
        return false;
    };
    if state.is_quitting.load(Ordering::SeqCst) || !state.sends_in_hand.load(Ordering::SeqCst) {
        return false;
    }
    request_app_leave(app, &state, Leave::Quit);
    true
}

/// Asks whether to quit or restart although a message being prepared is then
/// lost. Waits until it is answered.
pub async fn confirm_losing_sends(app: &AppHandle, leave: Leave) -> bool {
    let (title, message, confirm) = match leave {
        Leave::Quit => (
            "Quit before the message is sent?",
            "Dirac is still preparing a message to send. If you quit now, the message is lost.",
            PROMPT_QUIT_ANYWAY_LABEL,
        ),
        Leave::Restart => (
            "Restart before the message is sent?",
            "Dirac is still preparing a message to send. If you restart now, the message is lost.",
            PROMPT_RESTART_ANYWAY_LABEL,
        ),
    };
    let question = Question {
        title: title.to_owned(),
        message: message.to_owned(),
        warning: true,
        buttons: vec![confirm.to_owned(), PROMPT_CANCEL_LABEL.to_owned()],
        update: false,
    };
    message_box::ask_user(app, question).await == Some(0)
}

fn leave_app(app: &AppHandle, state: &DesktopState, leave: Leave) {
    // Marked first, so that the close-to-tray handler lets the window go.
    state.is_quitting.store(true, Ordering::SeqCst);
    match leave {
        Leave::Quit => app.exit(0),
        // Not `restart`, which on the main thread, where the menus and the
        // page's commands are answered, starts the next copy at once: the
        // app would leave without its end (`RunEvent::Exit`), where a
        // session renewal is let finish and the page's last writes and the
        // window's place are kept.
        Leave::Restart => app.request_restart(),
    }
}

/// Has the app leave as Quit does when the system ends the session or shuts
/// down (SIGTERM), which would otherwise end it where it stands. Nothing is
/// asked: the system waits for no answer. A second one ends it at once.
#[cfg(target_os = "linux")]
fn leave_when_told(app: &AppHandle) {
    const SIGTERM: i32 = 15;
    let app = app.clone();
    gtk::glib::unix_signal_add_once(SIGTERM, move || {
        leave_app(&app, &app.state::<DesktopState>(), Leave::Quit);
    });
}

fn show_main_window(app: &AppHandle) -> tauri::Result<()> {
    surface_main_window(app)
}

pub fn surface_main_window(app: &AppHandle) -> tauri::Result<()> {
    let window = main_window(app)?;

    #[cfg(target_os = "macos")]
    {
        app.set_activation_policy(tauri::ActivationPolicy::Regular)?;
        app.show()?;
    }

    // The screens may have changed while it was in the tray.
    #[cfg(windows)]
    if !window.is_visible().unwrap_or(true) {
        place_main_window(app);
    }
    window.show()?;
    let _ = window.unminimize();
    window.set_focus()?;
    update_tray_toggle_visibility_label(app, true)
}

/// Keeps the main window, about to be shown, on a screen that is there.
#[cfg(windows)]
pub fn place_main_window(app: &AppHandle) {
    let placed = main_window(app).and_then(|window| crate::placement::bring_within_reach(&window));
    if let Err(err) = placed {
        eprintln!("the window may be off the screen: {err}");
    }
}

fn hide_main_window(app: &AppHandle, state: &DesktopState) -> tauri::Result<()> {
    let window = main_window(app)?;
    window.hide()?;
    // Only freed memory goes back to the system: what the window shows, its
    // rooms and media, stay ready for when it comes back.
    dirac_host_tauri::trim_allocator();

    #[cfg(target_os = "macos")]
    app.set_activation_policy(tauri::ActivationPolicy::Accessory)?;

    update_tray_toggle_visibility_label(app, false)?;
    maybe_show_close_to_tray_notification(app, state)
}

/// Takes the main window off the screen while the update window stands for
/// the app, without the note that the app goes on in the tray.
#[cfg(windows)]
pub fn step_aside_for_update(app: &AppHandle) -> tauri::Result<()> {
    main_window(app)?.hide()?;
    update_tray_toggle_visibility_label(app, false)
}

fn update_tray_toggle_visibility_label(app: &AppHandle, visible: bool) -> tauri::Result<()> {
    let state = app.state::<DesktopState>();
    let Some(tray) = &state.tray else {
        return Ok(());
    };

    tray.toggle_visibility_item.set_text(if visible {
        TRAY_HIDE_LABEL
    } else {
        TRAY_SHOW_LABEL
    })
}

fn set_close_to_tray_enabled_inner(
    app: &AppHandle,
    state: &DesktopState,
    enabled: bool,
) -> tauri::Result<DesktopSettingsPayload> {
    let settings = update_settings(app, state, |settings| {
        settings.close_to_tray_enabled = enabled;
    })?;

    if let Some(tray) = &state.tray {
        tray.close_to_tray_item.set_checked(enabled)?;
    }
    emit_desktop_settings(app, &settings)?;

    Ok(DesktopSettingsPayload::from_settings(&settings, state))
}

fn mark_close_warning_seen(app: &AppHandle, state: &DesktopState) {
    note_told(app, state, |settings| settings.close_warning_seen = true);
}

fn maybe_show_close_to_tray_notification(
    app: &AppHandle,
    state: &DesktopState,
) -> tauri::Result<()> {
    let should_show = {
        let settings = state.settings.lock().unwrap();
        !settings.close_to_tray_toast_seen
    };

    if !should_show {
        return Ok(());
    }

    if let Some(notifications) = app.try_state::<std::sync::Arc<ShellNotifications>>() {
        let notifications = notifications.inner().clone();
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            // Said once, and only counted as said when it could be shown.
            let shown = notifications
                .show_notice("Dirac", "Dirac is still running in the tray.")
                .await;
            match shown {
                Ok(true) => note_told(&app, &app.state::<DesktopState>(), |settings| {
                    settings.close_to_tray_toast_seen = true;
                }),
                Ok(false) => {}
                Err(err) => eprintln!("failed to show close-to-tray notification: {err}"),
            }
        });
    }

    Ok(())
}

fn update_settings<F>(
    app: &AppHandle,
    state: &DesktopState,
    update: F,
) -> tauri::Result<DesktopSettings>
where
    F: FnOnce(&mut DesktopSettings),
{
    // Saved under the lock, so that two updates at once land on disk in the
    // order they were made, the later one last.
    let mut settings = state.settings.lock().unwrap();
    let was_unread = settings.proxy_url.as_deref() == Some(UNREAD_PROXY);
    change_settings(&mut settings, update, |changed| {
        save_settings(app, changed, was_unread)
    })?;
    Ok(settings.clone())
}

/// Changes the settings once the change is saved: one that could not be is
/// told as failed, and must neither be in force now nor go to disk with the
/// next change.
fn change_settings<E>(
    settings: &mut DesktopSettings,
    update: impl FnOnce(&mut DesktopSettings),
    save: impl FnOnce(&DesktopSettings) -> Result<(), E>,
) -> Result<(), E> {
    let mut changed = settings.clone();
    update(&mut changed);
    save(&changed)?;
    *settings = changed;
    Ok(())
}

/// Notes that the user was told something. That holds for this run also when
/// it cannot be saved: they are not told again at every close.
fn note_told(app: &AppHandle, state: &DesktopState, note: impl FnOnce(&mut DesktopSettings)) {
    let mut settings = state.settings.lock().unwrap();
    note(&mut settings);
    if let Err(err) = save_settings(app, &settings, false) {
        eprintln!("failed to save what the user was told about closing: {err}");
    }
}

fn emit_desktop_settings(app: &AppHandle, settings: &DesktopSettings) -> tauri::Result<()> {
    let state = app.state::<DesktopState>();
    app.emit(
        DESKTOP_SETTINGS_EVENT,
        DesktopSettingsPayload::from_settings(settings, &state),
    )
}

fn load_settings(app: &AppHandle) -> tauri::Result<DesktopSettings> {
    let path = settings_path(app)?;
    remove_partials(&path);
    match keep_private(&path) {
        Kept::Private | Kept::Missing => {}
        Kept::NotAFile => eprintln!(
            "the desktop settings are not a plain file: what they lead to is left as it is"
        ),
        Kept::Unenforced => eprintln!(
            "the file system of the desktop settings does not keep them private: other users of this computer may be able to read them"
        ),
        Kept::Failed(err) => eprintln!("could not make the desktop settings private: {err}"),
    }
    Ok(load_settings_from_path(&path))
}

/// What became of a settings file [`keep_private`] was given. Elsewhere than
/// on Unix nothing is changed, and the file is always taken as private.
#[derive(Debug)]
#[cfg_attr(not(unix), allow(dead_code))]
enum Kept {
    /// It is the user's alone.
    Private,
    /// There is none yet.
    Missing,
    /// It is a link, or anything else but a plain file: nothing was changed.
    NotAFile,
    /// Its file system keeps others' access whatever its mode says.
    Unenforced,
    Failed(io::Error),
}

/// Makes a settings file an earlier version wrote readable by the user
/// alone: it may hold a proxy's credentials. Only a plain file is changed,
/// through a handle to the very file that was looked at, so that a link put
/// in its place meanwhile is not followed.
fn keep_private(path: &Path) -> Kept {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let looked = match fs::symlink_metadata(path) {
            Ok(meta) => meta,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Kept::Missing,
            Err(err) => return Kept::Failed(err),
        };
        if !looked.file_type().is_file() {
            return Kept::NotAFile;
        }
        if looked.permissions().mode() & 0o077 == 0 {
            return Kept::Private;
        }
        let file = match fs::File::open(path) {
            Ok(file) => file,
            Err(err) => return Kept::Failed(err),
        };
        let opened = match file.metadata() {
            Ok(meta) => meta,
            Err(err) => return Kept::Failed(err),
        };
        if (opened.dev(), opened.ino()) != (looked.dev(), looked.ino()) {
            return Kept::NotAFile;
        }
        if let Err(err) = file.set_permissions(fs::Permissions::from_mode(0o600)) {
            return Kept::Failed(err);
        }
        match file.metadata() {
            Ok(meta) if meta.permissions().mode() & 0o077 == 0 => Kept::Private,
            Ok(_) => Kept::Unenforced,
            Err(err) => Kept::Failed(err),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Kept::Private
    }
}

/// The name of a partial file beside `path`: one of its own for each write,
/// so that two writes at once never share one.
fn partial_name(path: &Path) -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let mut name = path.file_name().unwrap_or_default().to_owned();
    name.push(format!(
        ".{}-{}.part",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    path.with_file_name(name)
}

/// Removes the partial files a write that never finished left beside `path`.
fn remove_partials(path: &Path) {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else {
        return;
    };
    let prefix = format!("{}.", name.to_string_lossy());
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let file = entry.file_name();
        let file = file.to_string_lossy();
        if file.starts_with(&prefix) && file.ends_with(".part") {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Writes a file readable by the user alone, whole or not at all: the
/// contents go to a new file beside it, which is the user's alone from the
/// moment it exists, and that file then takes the old one's place.
fn write_private(path: &Path, contents: &[u8]) -> io::Result<()> {
    let partial = partial_name(path);
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let written = options.open(&partial).and_then(|mut file| {
        file.write_all(contents)?;
        file.sync_all()?;
        fs::rename(&partial, path)
    });
    if written.is_err() {
        let _ = fs::remove_file(&partial);
    }
    written
}

/// Stands for a proxy that cannot be read from the settings, until the user
/// says ([`ask_about_unread_proxy`]): nothing answers there, so the app
/// stays offline.
const UNREAD_PROXY: &str = "http://127.0.0.1:9";

/// A proxy as the settings show it: nobody entered the stand-in.
fn proxy_to_show(url: Option<&str>) -> Option<String> {
    url.filter(|url| *url != UNREAD_PROXY).map(str::to_owned)
}

/// Where settings from which no proxy could be read are kept
/// ([`write_settings`]).
fn kept_beside(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_owned();
    name.push(".unreadable");
    path.with_file_name(name)
}

fn load_settings_from_path(path: &Path) -> DesktopSettings {
    match fs::read(path) {
        Ok(contents) => settings_in(&contents),
        // With one kept beside it, this is no first start: it was moved there
        // and no new one was written.
        Err(err) if err.kind() == io::ErrorKind::NotFound && !kept_beside(path).exists() => {
            DesktopSettings::default()
        }
        Err(err) => {
            eprintln!("could not read the desktop settings: {err}");
            each_setting("")
        }
    }
}

fn settings_in(contents: &[u8]) -> DesktopSettings {
    let contents = String::from_utf8_lossy(contents);
    serde_json::from_str(&contents).unwrap_or_else(|err| {
        eprintln!("the desktop settings are damaged, reading each by itself: {err}");
        each_setting(&contents)
    })
}

/// What can still be read of settings that do not read as a whole: each that
/// is there in `contents`, and the default for the others. So a file that is
/// cut off or was edited by hand does not take the proxy off, and one that
/// does not say whether there is a proxy has the user asked.
fn each_setting(contents: &str) -> DesktopSettings {
    fn said<T: serde::de::DeserializeOwned>(contents: &str, name: &str) -> Option<T> {
        let (_, after) = contents.split_once(&format!("\"{name}\""))?;
        let value = after.trim_start().strip_prefix(':')?;
        let mut values = serde_json::Deserializer::from_str(value).into_iter::<T>();
        values.next()?.ok()
    }
    let default = DesktopSettings::default();
    let or = |name, default| said(contents, name).unwrap_or(default);
    // Settings that are all there, one of them not as it should be.
    let without_proxy = || {
        serde_json::from_str::<serde_json::Map<_, serde_json::Value>>(contents)
            .is_ok_and(|all| !all.contains_key("proxyUrl"))
    };
    DesktopSettings {
        close_to_tray_enabled: or("closeToTrayEnabled", default.close_to_tray_enabled),
        close_warning_seen: or("closeWarningSeen", default.close_warning_seen),
        close_to_tray_toast_seen: or("closeToTrayToastSeen", default.close_to_tray_toast_seen),
        proxy_url: said::<Option<String>>(contents, "proxyUrl")
            .unwrap_or_else(|| (!without_proxy()).then(|| UNREAD_PROXY.to_owned())),
        calls_disabled: or("callsDisabled", default.calls_disabled),
    }
}

// The raw proxy string the webview was created with. Written exactly once by
// `launch_proxy_url` (called from main.rs before the app is built) and read
// back by `setup`, so the settings file is loaded once and the two sides can
// never disagree about which proxy is active.
static LAUNCH_PROXY_URL: OnceLock<Option<String>> = OnceLock::new();

/// The proxy to create the webview with, resolved before the Tauri app is
/// built — windows defined in the config are created before the `setup` hook
/// runs, so this cannot go through an `AppHandle`. Mirrors Tauri's
/// `app_config_dir` resolution (`config_dir()/{identifier}`).
pub fn launch_proxy_url(config: &tauri::Config) -> Option<Url> {
    let raw = resolve_launch_proxy(config);
    let url = raw.as_deref().and_then(|raw| parse_proxy_url(raw).ok());
    LAUNCH_PROXY_URL.set(raw).ok();
    url.map(webview_proxy_url)
}

fn resolve_launch_proxy(config: &tauri::Config) -> Option<String> {
    // Escape hatch: a proxy that does not work cuts the app off from every
    // homeserver, and the settings that clear it live inside the app, maybe
    // out of reach. This lets a stuck user launch clean from a shell;
    // the tray "Disable Proxy" item is the discoverable equivalent.
    if std::env::var_os("DIRAC_NO_PROXY").is_some() {
        eprintln!("DIRAC_NO_PROXY set; skipping the configured proxy for this launch");
        return None;
    }
    let path = dirs::config_dir()?
        .join(&config.identifier)
        .join(DESKTOP_SETTINGS_FILE);
    effective_proxy_url(&load_settings_from_path(&path))
}

/// The place of the button that connects among those of the question below.
const CONNECT_WITHOUT_PROXY: usize = 1;

/// Its first button, which Enter presses, leaves everything as it is, and so
/// does closing it.
fn unread_proxy_question() -> Question {
    let mut buttons = vec!["Not Now".to_owned(), "Connect Without a Proxy".to_owned()];
    // There, a box that is closed or could not be shown answers with its
    // last button.
    if cfg!(target_os = "macos") {
        buttons.push(PROMPT_CANCEL_LABEL.to_owned());
    }
    Question {
        title: "Connect without a proxy?".to_owned(),
        message: "Dirac could not read from its settings whether you use a proxy, so it is offline. To use a proxy, choose Not Now, then enter it in Settings or where you sign in.".to_owned(),
        warning: true,
        buttons,
        update: false,
    }
}

/// When the settings do not say which proxy the app is to use, or whether it
/// is to use one: asks, and connects only once the user says so.
fn ask_about_unread_proxy(app: &AppHandle) {
    if LAUNCH_PROXY_URL.get().cloned().flatten().as_deref() != Some(UNREAD_PROXY) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let answer = message_box::ask_user(&app, unread_proxy_question()).await;
        if answer == Some(CONNECT_WITHOUT_PROXY) {
            let state = app.state::<DesktopState>();
            if let Err(err) = disable_proxy_and_restart(&app, &state) {
                eprintln!("failed to connect without a proxy: {err}");
                let told = Question {
                    title: "Dirac is still offline".to_owned(),
                    message: format!("Dirac could not save its settings: {err}"),
                    warning: true,
                    buttons: Vec::new(),
                    update: false,
                };
                message_box::ask_user(&app, told).await;
            }
        }
    });
}

/// The launch proxy as the webview takes it, for a window opened later.
fn launch_proxy_for_webview() -> Option<Url> {
    let raw = LAUNCH_PROXY_URL.get()?.as_deref()?;
    parse_proxy_url(raw).ok().map(webview_proxy_url)
}

/// The label of the window single sign-on runs in when it must use the
/// app's proxy.
const SSO_WINDOW_LABEL: &str = "sso";

/// Whether a navigation of the single sign-on window is the homeserver
/// sending it back to the app: then the login token it carries, if any.
/// That navigation never happens, so the token goes nowhere else.
fn sso_return(url: &Url, back: &Url) -> Option<Option<String>> {
    let same = url.scheme() == back.scheme()
        && url.host_str() == back.host_str()
        && url.port_or_known_default() == back.port_or_known_default()
        && url.path() == back.path();
    same.then(|| {
        url.query_pairs()
            .find(|(key, _)| key == "loginToken")
            .map(|(_, token)| token.into_owned())
    })
}

/// The first major version of WebView2 whose environment can make a
/// private (InPrivate) webview: wry builds an ordinary one, which keeps
/// cookies, on anything older.
#[cfg(windows)]
const PRIVATE_WEBVIEW2: u32 = 101;

/// Prefixed to the error of a sign-on window that cannot be opened as it
/// must, so the UI says why instead of taking it for the user giving up.
const UNAVAILABLE: &str = "unavailable: ";

/// Why a sign-on window cannot be what it promises (the app's proxy, and
/// nothing kept), if it cannot. It is offered only for the proxy's sake.
fn private_window_unavailable() -> Option<String> {
    if !webview_proxy_supported() {
        return Some(
            "this version of macOS cannot send a window of the app through a proxy (macOS 14 \
             or later can); sign in in your browser"
                .to_owned(),
        );
    }
    if launch_proxy_for_webview().is_none() {
        return Some(
            "Dirac is not using a proxy, so single sign-on happens in your browser".to_owned(),
        );
    }
    #[cfg(windows)]
    {
        let version = tauri::webview_version().unwrap_or_default();
        let major = version
            .split('.')
            .next()
            .and_then(|major| major.parse::<u32>().ok());
        if !major.is_some_and(|major| major >= PRIVATE_WEBVIEW2) {
            return Some(format!(
                "this version of Microsoft Edge WebView2 ({version}) cannot open a private \
                 window; update WebView2, or sign in in your browser"
            ));
        }
    }
    None
}

/// Opens `url` in the app's private window, through the app's proxy. It
/// keeps nothing (no cookies) once it closes, and the page in it can open
/// no other window, download nothing and is granted no permission: a
/// provider that signs in through a popup fails there, and the user signs
/// in in the browser instead. `on_navigation` sees every navigation and
/// decides whether it goes ahead.
async fn open_private_window(
    app: &AppHandle,
    url: Url,
    title: &str,
    on_navigation: impl Fn(&Url) -> bool + Send + 'static,
) -> Result<tauri::WebviewWindow, String> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err("the sign-on address is not a web address".to_owned());
    }
    if let Some(why) = private_window_unavailable() {
        return Err(format!("{UNAVAILABLE}{why}"));
    }
    let proxy = launch_proxy_for_webview().ok_or_else(|| format!("{UNAVAILABLE}no proxy"))?;
    // A sign-on started again replaces the one before.
    if let Some(previous) = app.get_webview_window(SSO_WINDOW_LABEL) {
        let _ = previous.destroy();
    }
    // On macOS the window opens on a blank page, and goes to `url` once
    // screen capture is off in it, read back from WebKit (see
    // `wkwebview_capture`); if that cannot be done, it closes and the user
    // signs in in the browser instead.
    #[cfg(target_os = "macos")]
    let (first, then) = (
        WebviewUrl::External("about:blank".parse().expect("an address")),
        Some(url),
    );
    #[cfg(not(target_os = "macos"))]
    let (first, then) = (WebviewUrl::External(url), None::<Url>);
    let (theme, background) = crate::appearance::for_new_window(app);
    let window = WebviewWindowBuilder::new(app, SSO_WINDOW_LABEL, first)
        .title(title)
        .theme(theme)
        .background_color(background)
        .inner_size(520.0, 720.0)
        .incognito(true)
        .proxy_url(proxy)
        .on_navigation(on_navigation)
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .on_download(|_, _| false)
        .on_permission_request(|_, _| tauri::webview::PermissionResponse::Deny)
        .build()
        .map_err(|err| format!("{UNAVAILABLE}opening the sign-on window: {err}"))
        .inspect(deny_screen)?;
    if let Some(url) = then {
        restrict_then_open(&window, url).await?;
    }
    Ok(window)
}

/// Turns screen capture off in the private window, checks that it is, and
/// only then opens `url` in it (macOS). The window closes when it cannot.
#[cfg(target_os = "macos")]
async fn restrict_then_open(window: &tauri::WebviewWindow, url: Url) -> Result<(), String> {
    let (done, mut restricted) = tauri::async_runtime::channel::<Result<(), String>>(1);
    let attached = window.with_webview(move |webview| {
        // SAFETY: Wry's WKWebView of the private window, on the main thread.
        let result = unsafe { crate::wkwebview_capture::restrict_other_window(webview.inner()) };
        let _ = done.try_send(result.map_err(str::to_owned));
    });
    let result = match attached {
        Ok(()) => restricted
            .recv()
            .await
            .unwrap_or_else(|| Err("no answer".to_owned())),
        Err(err) => Err(err.to_string()),
    };
    if let Err(why) = result {
        let _ = window.destroy();
        return Err(format!(
            "{UNAVAILABLE}screen capture could not be turned off: {why}"
        ));
    }
    window.navigate(url).map_err(|err| {
        let _ = window.destroy();
        format!("{UNAVAILABLE}opening the page: {err}")
    })
}

#[cfg(not(target_os = "macos"))]
async fn restrict_then_open(_: &tauri::WebviewWindow, _: Url) -> Result<(), String> {
    Ok(())
}

/// WebView2 puts no screen capture to the permission handler: the private
/// window's are canceled by one of their own, and a window that cannot
/// have it closes. On macOS screen capture is turned off in it.
fn deny_screen(window: &tauri::WebviewWindow) {
    #[cfg(windows)]
    {
        let closing = window.clone();
        let attached = window.with_webview(move |webview| {
            let denied = unsafe { webview.controller().CoreWebView2() }
                .and_then(|core| crate::webview2_capture::deny_screen(&core));
            if let Err(err) = denied {
                eprintln!("failed to refuse screen capture in the private window: {err}");
                let _ = closing.destroy();
            }
        });
        if let Err(err) = attached {
            eprintln!("failed to refuse screen capture in the private window: {err}");
            let _ = window.destroy();
        }
    }
    // macOS: `restrict_then_open`, before the window loads the page.
    #[cfg(not(windows))]
    let _ = window;
}

/// Single sign-on in a window of the app, which uses the app's proxy, unlike
/// the system browser. Opens `url`, the homeserver's sign-on page, and
/// resolves to the login token once the homeserver sends the window back to
/// `back`. Fails when the user closes it first, and, with an error that
/// starts `unavailable: `, when the window cannot use the proxy or keep
/// nothing.
#[tauri::command]
pub async fn sso_in_app(app: AppHandle, url: String, back: String) -> Result<String, String> {
    let url = Url::parse(&url).map_err(|err| format!("invalid sign-on address: {err}"))?;
    let back = Url::parse(&back).map_err(|err| format!("invalid return address: {err}"))?;
    let (done, mut finished) = tauri::async_runtime::channel::<Option<String>>(1);
    let returned = done.clone();
    let window = open_private_window(
        &app,
        url,
        "Single Sign-On",
        move |navigation| match sso_return(navigation, &back) {
            Some(token) => {
                let _ = returned.try_send(token);
                false
            }
            None => true,
        },
    )
    .await?;
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            let _ = done.try_send(None);
        }
    });
    let token = finished.recv().await.flatten();
    let _ = window.destroy();
    token.ok_or_else(|| "the sign-on window closed before signing in".to_owned())
}

/// A page of the homeserver's own for a step it asks for (single sign-on
/// to confirm who is there, a CAPTCHA), in the same private window through
/// the app's proxy. Resolves once the user closes the window; the app then
/// asks the homeserver whether the step is done.
#[tauri::command]
pub async fn page_in_app(app: AppHandle, url: String) -> Result<(), String> {
    let url = Url::parse(&url).map_err(|err| format!("invalid page address: {err}"))?;
    let (done, mut finished) = tauri::async_runtime::channel::<()>(1);
    let window = open_private_window(&app, url, "Dirac", |_| true).await?;
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            let _ = done.try_send(());
        }
    });
    finished.recv().await;
    Ok(())
}

/// The launch proxy for native (reqwest-based) clients: the backend and the
/// updater. Keeps the raw scheme: socks5h means proxy-side DNS to reqwest.
pub fn launch_proxy_for_native() -> Option<Url> {
    let raw = LAUNCH_PROXY_URL.get()?.as_deref()?;
    parse_proxy_url(raw).ok()
}

// The OS-level webview proxy APIs (Network framework, WebKitGTK's GLib
// resolver, WebView2) all resolve hostnames proxy-side already, so socks5h —
// which only exists to request that from reqwest — maps to plain socks5 for
// the window config, which is the only scheme they accept.
fn webview_proxy_url(mut url: Url) -> Url {
    if url.scheme() == "socks5h" {
        let _ = url.set_scheme("socks5");
    }
    url
}

// The proxy that actually gets applied at launch: the saved setting, unless it
// is invalid or the OS webview can't proxy at all (macOS < 14, where setting
// the WKWebsiteDataStore proxy key could even crash webview creation).
fn effective_proxy_url(settings: &DesktopSettings) -> Option<String> {
    if !webview_proxy_supported() {
        if settings.proxy_url.is_some() {
            eprintln!("proxy configured but not supported on this OS; connecting directly");
        }
        return None;
    }
    validated_proxy_url(settings)
}

// The saved proxy setting as it is applied at launch: one that is no proxy's
// address counts as one that cannot be read.
// Keeping this the *raw* string (not the Url round-trip, which normalizes,
// e.g. appends "/" to http URLs) lets the restart-required check compare
// like with like.
fn validated_proxy_url(settings: &DesktopSettings) -> Option<String> {
    let url = settings.proxy_url.as_deref().filter(|url| !url.is_empty())?;
    match parse_proxy_url(url) {
        Ok(_) => Some(url.to_string()),
        Err(err) => {
            eprintln!("the saved proxy is none the app can use: {err}");
            Some(UNREAD_PROXY.to_owned())
        }
    }
}

fn parse_proxy_url(url: &str) -> Result<Url, String> {
    let parsed = Url::parse(url).map_err(|err| format!("invalid proxy URL: {err}"))?;
    // socks5h:// sends hostnames to the proxy for resolution instead of
    // resolving them locally — with plain socks5:// the native HTTP client
    // leaks every destination hostname to the local DNS resolver, so it is
    // the scheme to prefer for Tor.
    if !matches!(parsed.scheme(), "http" | "socks5" | "socks5h") {
        return Err("proxy URL must use the http://, socks5:// or socks5h:// scheme".to_string());
    }
    if parsed.host_str().is_none() {
        return Err("proxy URL is missing a host".to_string());
    }
    Ok(parsed)
}

// The webview-level proxy needs OS support: WebView2 and WebKitGTK have it;
// WKWebView only gained proxy APIs in macOS 14 (and needs Tauri's
// `macos-proxy` feature, enabled in Cargo.toml). Cached: the answer cannot
// change while the process runs, and the macOS probe spawns a subprocess.
fn webview_proxy_supported() -> bool {
    #[cfg(target_os = "macos")]
    {
        static SUPPORTED: OnceLock<bool> = OnceLock::new();
        *SUPPORTED.get_or_init(|| macos_major_version().is_some_and(|major| major >= 14))
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

#[cfg(target_os = "macos")]
fn macos_major_version() -> Option<u32> {
    let output = std::process::Command::new("sw_vers")
        .arg("-productVersion")
        .output()
        .ok()?;
    let version = String::from_utf8(output.stdout).ok()?;
    version.trim().split('.').next()?.parse().ok()
}

fn save_settings(
    app: &AppHandle,
    settings: &DesktopSettings,
    was_unread: bool,
) -> tauri::Result<()> {
    write_settings(&settings_path(app)?, settings, was_unread)?;
    Ok(())
}

/// Writes the settings. A file from which no proxy could be read is kept
/// beside them first, as it may still say to a person what it was. With
/// `was_unread`, the app knew of no proxy until this change: one that can be
/// read by now stays, or its file is kept, where the change is of the proxy.
fn write_settings(path: &Path, settings: &DesktopSettings, was_unread: bool) -> io::Result<()> {
    let aside = kept_beside(path);
    let mut settings = settings.clone();
    match fs::read(path) {
        Ok(old) => {
            let said = settings_in(&old);
            if settings.proxy_url.as_deref() == Some(UNREAD_PROXY) {
                settings.proxy_url = said.proxy_url.clone();
            }
            let proxy = validated_proxy_url(&said);
            let lost = was_unread && proxy.is_some() && said.proxy_url != settings.proxy_url;
            // Written since, with the stand-in and nothing after it: it is
            // kept already.
            let kept = || String::from_utf8_lossy(&old).contains(&format!("\"{UNREAD_PROXY}\""));
            if (lost || proxy.as_deref() == Some(UNREAD_PROXY)) && !kept() {
                write_private(&aside, &old)?;
            }
        }
        // The first ones, or the old ones were moved aside before and the new
        // ones never came.
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        // One that cannot be read can still be given a second name, or, where
        // the system refuses that for another user's, be moved.
        Err(_) => {
            let partial = partial_name(&aside);
            let linked = fs::hard_link(path, &partial);
            if linked.and_then(|()| fs::rename(&partial, &aside)).is_err() {
                let _ = fs::remove_file(&partial);
                fs::rename(path, &aside)?;
            }
        }
    }
    let contents = serde_json::to_vec_pretty(&settings).map_err(io::Error::other)?;
    write_private(path, &contents)
}

fn settings_path(app: &AppHandle) -> tauri::Result<PathBuf> {
    let dir = app.path().app_config_dir()?;
    fs::create_dir_all(&dir)?;
    Ok(dir.join(DESKTOP_SETTINGS_FILE))
}

fn main_window(app: &AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    app.get_webview_window(MAIN_WINDOW_LABEL)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "main window not found").into())
}

/// Whether the main window is on screen: shown, and not minimized. It may
/// be behind other windows.
pub fn main_window_on_screen(app: &AppHandle) -> bool {
    main_window(app).is_ok_and(|window| {
        window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(true)
    })
}

/// The main window's handle, for a box that stays above it.
#[cfg(windows)]
pub fn main_window_handle(app: &AppHandle) -> Option<isize> {
    Some(main_window(app).ok()?.hwnd().ok()?.0 as isize)
}

/// The main window, for a box that stays with it. On the main thread.
#[cfg(target_os = "linux")]
pub fn main_gtk_window(app: &AppHandle) -> Option<gtk::ApplicationWindow> {
    main_window(app).ok()?.gtk_window().ok()
}

/// Reflect unread/ping state on the OS taskbar, dock, or tray — the desktop
/// counterpart of the browser favicon dot. `ping` is the mention/highlight
/// count; `unread` is true when any non-muted room has unread messages. Each
/// platform uses its native affordance: macOS a dock badge (a count for pings,
/// a dot for plain unreads), Windows a taskbar overlay icon, Linux a tray-icon
/// variant plus a Unity launcher count where the launcher supports it. Muted
/// rooms are already filtered out on the web side, so this honors the user's
/// notification settings.
/// The last unread state shown, drawn again when Windows changes its theme.
#[cfg(target_os = "windows")]
static SHOWN_BADGE: Mutex<(bool, u32)> = Mutex::new((false, 0));

fn apply_unread_badge(app: &AppHandle, unread: bool, ping: u32) -> tauri::Result<()> {
    #[cfg(target_os = "windows")]
    {
        *SHOWN_BADGE.lock().unwrap() = (unread, ping);
    }
    if let Ok(window) = main_window(app) {
        #[cfg(target_os = "macos")]
        {
            if ping > 0 {
                window.set_badge_label(None)?;
                window.set_badge_count(Some(i64::from(ping)))?;
            } else if unread {
                window.set_badge_count(None)?;
                window.set_badge_label(Some("●".to_string()))?;
            } else {
                window.set_badge_count(None)?;
                window.set_badge_label(None)?;
            }
        }

        #[cfg(target_os = "windows")]
        {
            let overlay = if ping > 0 {
                Some(tauri::include_image!("icons/overlay-ping.png"))
            } else if unread {
                Some(tauri::include_image!("icons/overlay-unread.png"))
            } else {
                None
            };
            window.set_overlay_icon(overlay)?;
        }

        #[cfg(target_os = "linux")]
        {
            // Unity-style launchers render a numeric badge; only pings carry a count.
            window.set_badge_count(if ping > 0 {
                Some(i64::from(ping))
            } else {
                None
            })?;
        }
    }

    // Tray-icon variant: the one indicator every platform can show.
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let icon = tray_icon(app, unread, ping);
        tray.set_icon(icon)?;
        #[cfg(target_os = "macos")]
        tray.set_icon_as_template(true)?;
    }

    Ok(())
}

/// The tray's picture for the unread state: the mark with a gray dot for
/// unread messages, a red one for mentions. macOS menu-bar icons are template
/// images, recolored to match the light or dark menu bar, so the dot shows
/// there as a monochrome badge while the colored dock badge carries the
/// red/count distinction. Windows says whether its taskbar is light or dark,
/// and the mark is drawn for that ground. A Linux panel's color cannot be
/// known, so there the mark comes on its own white field, as the app icon.
fn tray_icon(app: &AppHandle, unread: bool, ping: u32) -> Option<tauri::image::Image<'_>> {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        Some(if ping > 0 {
            tauri::include_image!("icons/tray-macos-ping.png")
        } else if unread {
            tauri::include_image!("icons/tray-macos-unread.png")
        } else {
            tauri::include_image!("icons/tray-macos.png")
        })
    }
    #[cfg(target_os = "windows")]
    {
        let _ = app;
        Some(match (ping > 0, unread, taskbar_is_light()) {
            (true, _, true) => tauri::include_image!("icons/tray-ping-light.png"),
            (true, _, false) => tauri::include_image!("icons/tray-ping-dark.png"),
            (false, true, true) => tauri::include_image!("icons/tray-unread-light.png"),
            (false, true, false) => tauri::include_image!("icons/tray-unread-dark.png"),
            (false, false, true) => tauri::include_image!("icons/tray-light.png"),
            (false, false, false) => tauri::include_image!("icons/tray-dark.png"),
        })
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        if ping > 0 {
            Some(tauri::include_image!("icons/tray-ping.png"))
        } else if unread {
            Some(tauri::include_image!("icons/tray-unread.png"))
        } else {
            app.default_window_icon().cloned()
        }
    }
}

/// Whether the Windows taskbar is drawn light ("Choose your default Windows
/// mode" in the color settings). Dark when the setting cannot be read, as
/// Windows draws it by default.
#[cfg(target_os = "windows")]
fn taskbar_is_light() -> bool {
    use windows::core::w;
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};

    let mut value: u32 = 0;
    let mut size = std::mem::size_of::<u32>() as u32;
    // SAFETY: the value is a DWORD (RRF_RT_REG_DWORD refuses anything else)
    // and `value` has room for exactly the `size` bytes given.
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"),
            w!("SystemUsesLightTheme"),
            RRF_RT_REG_DWORD,
            None,
            Some((&mut value as *mut u32).cast()),
            Some(&mut size),
        )
    };
    status.is_ok() && value == 1
}

fn setup_tray(
    app: &mut App,
    app_handle: &AppHandle,
    close_to_tray_enabled: bool,
) -> Option<TrayState> {
    // `build_tray` can fail in two ways. The benign one is a returned `Err`.
    // The other is a *panic*: on Linux the app-indicator backend
    // (libappindicator-sys) calls `panic!` if it cannot `dlopen`
    // libayatana-appindicator3 or its GLib dependencies. This happens in the
    // wild when an AppImage bundles a GLib older than the system appindicator
    // libs were built against — the bundled GLib loads first and is missing
    // symbols like `g_once_init_leave_pointer`, so the indicator init aborts.
    // A panic unwinds straight past the `?`-based handling below, taking the
    // whole app down on launch (exit code 101). Catch it so a missing or
    // incompatible tray degrades to "run without a tray icon" instead of
    // crashing. `tray` being `None` is already a fully supported state.
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        build_tray(app, app_handle, close_to_tray_enabled)
    }));

    match outcome {
        Ok(Ok(tray)) => Some(tray),
        Ok(Err(err)) => {
            eprintln!("failed to initialize tray support, continuing without tray: {err}");
            None
        }
        Err(panic) => {
            let reason = panic
                .downcast_ref::<&str>()
                .map(|s| (*s).to_string())
                .or_else(|| panic.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "unknown panic".to_string());
            eprintln!("tray initialization panicked, continuing without tray: {reason}");
            None
        }
    }
}

fn build_tray(
    app: &mut App,
    app_handle: &AppHandle,
    close_to_tray_enabled: bool,
) -> tauri::Result<TrayState> {
    let toggle_visibility_item =
        MenuItemBuilder::with_id(TRAY_TOGGLE_VISIBILITY_ID, TRAY_HIDE_LABEL).build(app)?;
    let close_to_tray_item =
        CheckMenuItemBuilder::with_id(TRAY_CLOSE_TO_TRAY_ID, "Keep running when window is closed")
            .checked(close_to_tray_enabled)
            .build(app)?;
    let open_in_browser_item =
        MenuItemBuilder::with_id(TRAY_OPEN_IN_BROWSER_ID, "Open in Browser").build(app)?;
    let quit_item = MenuItemBuilder::with_id(TRAY_QUIT_ID, "Quit").build(app)?;
    let separator = PredefinedMenuItem::separator(app)?;

    // Escape hatch, offered only when a proxy was applied at this launch: a
    // proxy that does not work cuts the app off from every homeserver, and
    // the other way to clear the setting lives inside the app.
    let disable_proxy_item = if LAUNCH_PROXY_URL.get().cloned().flatten().is_some() {
        Some(
            MenuItemBuilder::with_id(TRAY_DISABLE_PROXY_ID, "Disable Proxy and Restart")
                .build(app)?,
        )
    } else {
        None
    };

    let update_item = updates::supported(app_handle)
        .then(|| update_item(app_handle))
        .transpose()?;

    let mut items: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = vec![
        &toggle_visibility_item,
        &open_in_browser_item,
        &close_to_tray_item,
    ];
    if let Some(item) = &disable_proxy_item {
        items.push(item);
    }
    items.push(&separator);
    if let Some(item) = &update_item {
        items.push(item);
    }
    items.push(&quit_item);
    let tray_menu = Menu::with_items(app, &items)?;

    let mut tray_builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&tray_menu)
        .show_menu_on_left_click(false)
        .tooltip("Dirac");

    if let Some(icon) = tray_icon(app_handle, false, 0) {
        tray_builder = tray_builder.icon(icon);
    }
    #[cfg(target_os = "macos")]
    {
        tray_builder = tray_builder.icon_as_template(true);
    }

    tray_builder.build(app_handle)?;

    Ok(TrayState {
        toggle_visibility_item,
        close_to_tray_item,
        update_item,
    })
}

/// "Check for Updates…", for the tray menu and the app menu on macOS. What
/// it says later comes through [`show_update_item`].
pub fn update_item(app: &AppHandle) -> tauri::Result<MenuItem<tauri::Wry>> {
    MenuItemBuilder::with_id(updates::ITEM_ID, "Check for Updates…").build(app)
}

/// Puts what `item` says into the menus. On the main thread.
pub fn show_update_item(app: &AppHandle, item: &crate::update_checks::Item) {
    let show = |shown: &MenuItem<tauri::Wry>| {
        let done = shown
            .set_text(&item.label)
            .and_then(|()| shown.set_enabled(item.enabled));
        if let Err(err) = done {
            eprintln!("failed to show the state of updates in a menu: {err}");
        }
    };
    let state = app.state::<DesktopState>();
    if let Some(shown) = state
        .tray
        .as_ref()
        .and_then(|tray| tray.update_item.as_ref())
    {
        show(shown);
    }
    #[cfg(target_os = "macos")]
    for menu in app
        .menu()
        .and_then(|menu| menu.items().ok())
        .unwrap_or_default()
    {
        if let Some(tauri::menu::MenuItemKind::MenuItem(shown)) = menu
            .as_submenu()
            .and_then(|menu| menu.get(updates::ITEM_ID))
        {
            show(&shown);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn the_settings_are_the_user_s_alone() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let dir = std::env::temp_dir().join(format!("dirac-settings-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(DESKTOP_SETTINGS_FILE);

        // A new file is the user's alone, and so is one that replaces a file
        // an earlier version left readable by others.
        write_private(&path, b"{}").unwrap();
        assert_eq!(mode(&path), 0o600);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        write_private(&path, b"{\"a\":1}").unwrap();
        assert_eq!(mode(&path), 0o600);
        assert_eq!(fs::read(&path).unwrap(), b"{\"a\":1}");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);

        // One left readable by others is made private at start.
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(matches!(keep_private(&path), Kept::Private));
        assert_eq!(mode(&path), 0o600);
        assert!(matches!(
            keep_private(&dir.join("none.json")),
            Kept::Missing
        ));

        // A link is not followed: what it points to is left as it is.
        let target = dir.join("elsewhere");
        fs::write(&target, b"").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o644)).unwrap();
        let link = dir.join("linked.json");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(matches!(keep_private(&link), Kept::NotAFile));
        assert_eq!(mode(&target), 0o644);

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn damaged_settings_keep_what_can_still_be_read() {
        let dir = std::env::temp_dir().join(format!("dirac-settings-bad-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(DESKTOP_SETTINGS_FILE);
        let read = |contents: &[u8]| {
            fs::write(&path, contents).unwrap();
            let settings = load_settings_from_path(&path);
            (
                settings.close_to_tray_enabled,
                settings.calls_disabled,
                validated_proxy_url(&settings),
            )
        };
        let proxy = || Some("socks5h://127.0.0.1:9050".to_owned());
        let whole = serde_json::to_vec_pretty(&DesktopSettings {
            close_to_tray_enabled: false,
            proxy_url: proxy(),
            calls_disabled: true,
            ..Default::default()
        })
        .unwrap();
        assert_eq!(read(&whole), (false, true, proxy()));

        // Cut off after the proxy. Within it or before it, what the proxy is
        // cannot be read.
        let unread = || Some(UNREAD_PROXY.to_owned());
        let text = std::str::from_utf8(&whole).unwrap();
        let end = text.find(":9050\"").unwrap() + ":9050\"".len();
        for (cut, proxy) in [
            (end + 1, proxy()),
            (end, proxy()),
            (end - 1, unread()),
            (end - 3, unread()),
            (text.find("proxyUrl").unwrap(), unread()),
        ] {
            assert_eq!(read(&whole[..cut]), (false, false, proxy), "{cut}");
        }
        // A setting that is not what it should be, one that is missing, a
        // mark before the text, a comma too many, bytes that are no text.
        for (contents, tray) in [
            (r#"{"closeToTrayEnabled":"no","proxyUrl":"#, true),
            (r#"{"proxyUrl":"#, true),
            ("\u{feff}{\"closeToTrayEnabled\":false,\"proxyUrl\":", false),
            (r#"{"closeToTrayEnabled":false,,"proxyUrl": "#, false),
        ] {
            let contents = format!(
                r#"{contents}"socks5h://127.0.0.1:9050","callsDisabled":true}}"#
            );
            assert_eq!(read(contents.as_bytes()), (tray, true, proxy()), "{contents}");
        }
        let mut contents = whole.clone();
        contents.extend([0xff, 0xfe]);
        assert_eq!(read(&contents), (false, true, proxy()));

        // Settings that say there is no proxy, or that have none.
        for contents in [
            r#"{"proxyUrl":null,"callsDisabled":true"#,
            r#"{"callsDisabled":true}"#,
            r#"{"closeToTrayEnabled":1,"proxyUrl":"","callsDisabled":true}"#,
        ] {
            assert_eq!(read(contents.as_bytes()), (true, true, None), "{contents}");
        }
        // Whole ones whose proxy is none, and files that say nothing.
        let other = text.replace("socks5h://", "socks9://");
        assert_eq!(read(other.as_bytes()), (false, true, unread()));
        for contents in [&b""[..], &[0; 200], b"{", br#"{"proxyUrl":7}"#] {
            assert_eq!(read(contents), (true, false, unread()), "{contents:?}");
        }
        // A file that cannot be read as one, and none, as at the first start.
        let settings = load_settings_from_path(&dir);
        assert_eq!(validated_proxy_url(&settings), unread());
        let settings = load_settings_from_path(&dir.join("none.json"));
        assert_eq!(validated_proxy_url(&settings), None);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Enter, and closing the box, leave the app offline and the settings as
    /// they are.
    #[test]
    fn connecting_without_a_proxy_takes_a_choice() {
        let buttons = unread_proxy_question().buttons;
        assert_eq!(buttons[0], "Not Now");
        assert_eq!(buttons[CONNECT_WITHOUT_PROXY], "Connect Without a Proxy");
        if cfg!(target_os = "macos") {
            assert_ne!(buttons.last(), buttons.get(CONNECT_WITHOUT_PROXY));
        }
        // The pages show no address that nobody entered.
        assert_eq!(proxy_to_show(Some(UNREAD_PROXY)), None);
        assert_eq!(proxy_to_show(None), None);
        let own = "socks5h://127.0.0.1:9050";
        assert_eq!(proxy_to_show(Some(own)).as_deref(), Some(own));
    }

    /// What the settings said of the proxy is there still after they were
    /// saved anew, until one can be read from them again.
    #[test]
    fn settings_without_a_readable_proxy_are_kept_beside_the_new_ones() {
        let dir = std::env::temp_dir().join(format!("dirac-settings-kept-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(DESKTOP_SETTINGS_FILE);
        let aside = dir.join(format!("{DESKTOP_SETTINGS_FILE}.unreadable"));
        let save = |settings: &DesktopSettings| {
            write_settings(&path, settings, false).unwrap();
        };
        // At the first start, and with settings that can be read, there is
        // nothing to keep.
        save(&DesktopSettings::default());
        save(&DesktopSettings::default());
        assert!(!aside.exists());

        let cut = br#"{"proxyUrl":"socks5h://127.0.0.1:90"#;
        fs::write(&path, cut).unwrap();
        // Another setting is changed, twice: whether there is a proxy is as
        // unknown as before.
        for calls_disabled in [true, false] {
            let mut settings = load_settings_from_path(&path);
            settings.calls_disabled = calls_disabled;
            save(&settings);
            assert_eq!(fs::read(&aside).unwrap(), cut);
            let settings = load_settings_from_path(&path);
            assert_eq!(settings.calls_disabled, calls_disabled);
            assert_eq!(validated_proxy_url(&settings).as_deref(), Some(UNREAD_PROXY));
        }
        // No proxy, as the user chose.
        save(&DesktopSettings::default());
        assert_eq!(validated_proxy_url(&load_settings_from_path(&path)), None);
        assert_eq!(fs::read(&aside).unwrap(), cut);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&aside).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        // An address that is none, saved by hand, and ones that were cut off
        // and begin as the stand-in does.
        for other in [
            &br#"{"proxyUrl":"socks9://127.0.0.1:9050"}"#[..],
            br#"{"proxyUrl":"http://127.0.0.1:9050"#,
            br#"{"proxyUrl":"http://127.0.0.1:9"#,
        ] {
            fs::write(&path, other).unwrap();
            save(&DesktopSettings::default());
            assert_eq!(fs::read(&aside).unwrap(), other);
        }
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A file that could not be read when the app started and can be when the
    /// settings are saved: its proxy stays, or it is kept if the user chose
    /// otherwise.
    #[test]
    fn a_proxy_that_can_be_read_again_is_not_lost() {
        let dir = std::env::temp_dir().join(format!("dirac-settings-again-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(DESKTOP_SETTINGS_FILE);
        let aside = kept_beside(&path);
        let save = |settings: &DesktopSettings| write_settings(&path, settings, true).unwrap();
        // As read from a file that cannot be, with another setting changed.
        let changed = DesktopSettings {
            calls_disabled: true,
            ..load_settings_from_path(&dir)
        };
        assert_eq!(changed.proxy_url.as_deref(), Some(UNREAD_PROXY));

        let own = r#"{"closeToTrayEnabled":true,"closeWarningSeen":true,"closeToTrayToastSeen":true,"proxyUrl":"socks5h://127.0.0.1:9050"}"#;
        fs::write(&path, own).unwrap();
        for _ in 0..2 {
            save(&changed);
            let now = load_settings_from_path(&path);
            assert_eq!(now.proxy_url.as_deref(), Some("socks5h://127.0.0.1:9050"));
            assert!(now.calls_disabled && !aside.exists());
        }
        // The user connects without a proxy, or enters another.
        for chosen in [None, Some("http://127.0.0.1:8080".to_owned())] {
            fs::write(&path, own).unwrap();
            let settings = DesktopSettings {
                proxy_url: chosen.clone(),
                ..Default::default()
            };
            save(&settings);
            assert_eq!(load_settings_from_path(&path).proxy_url, chosen);
            assert_eq!(fs::read_to_string(&aside).unwrap(), own);
            fs::remove_file(&aside).unwrap();
        }
        // A file that is gone says nothing of a proxy.
        fs::remove_file(&path).unwrap();
        save(&changed);
        let settings = load_settings_from_path(&path);
        assert_eq!(settings.proxy_url.as_deref(), Some(UNREAD_PROXY));
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Settings that can neither be read nor given a second name, as those of
    /// another user (here a folder in their place), are moved aside: the new
    /// ones are saved all the same.
    #[test]
    fn settings_that_can_only_be_moved_do_not_hold_up_the_new_ones() {
        let dir = std::env::temp_dir().join(format!("dirac-settings-moved-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join(DESKTOP_SETTINGS_FILE);
        fs::create_dir_all(path.join("old")).unwrap();
        let new = DesktopSettings::default();
        let aside = dir.join(format!("{DESKTOP_SETTINGS_FILE}.unreadable"));
        write_settings(&path, &new, true).unwrap();
        assert_eq!(validated_proxy_url(&load_settings_from_path(&path)), None);
        assert!(aside.join("old").exists());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);

        // Moved, and the new ones not written: whether there is a proxy is
        // as unknown as before, and the next ones are saved.
        fs::remove_file(&path).unwrap();
        let settings = load_settings_from_path(&path);
        assert_eq!(validated_proxy_url(&settings).as_deref(), Some(UNREAD_PROXY));
        write_settings(&path, &new, true).unwrap();
        assert_eq!(validated_proxy_url(&load_settings_from_path(&path)), None);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Where the app looks for a proxy it cannot read, nothing answers, and
    /// it is an address both the webview and the backend take.
    #[test]
    fn an_unread_proxy_leads_nowhere() {
        let url = parse_proxy_url(UNREAD_PROXY).unwrap();
        assert_eq!(url.host_str(), Some("127.0.0.1"));
        // One only an administrator's program may listen on.
        assert!(url.port().unwrap() < 1024);
    }

    #[test]
    fn settings_saved_at_once_are_each_written_whole() {
        let dir = std::env::temp_dir().join(format!("dirac-settings-race-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(DESKTOP_SETTINGS_FILE);
        // Two windows changing settings at the same moment each write a
        // partial file of their own: neither removes nor takes the other's.
        let writers: Vec<_> = (0..8)
            .map(|n| {
                let path = path.clone();
                std::thread::spawn(move || {
                    (0..50)
                        .map(|i| {
                            write_private(&path, format!("{{\"writer\":{n},\"i\":{i}}}").as_bytes())
                        })
                        .filter(Result::is_err)
                        .count()
                })
            })
            .collect();
        let failed: usize = writers.into_iter().map(|w| w.join().unwrap()).sum();
        assert_eq!(failed, 0);
        let last: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert!(last["writer"].is_number());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);

        // A partial file a write left behind goes at the next start.
        fs::write(partial_name(&path), b"{").unwrap();
        remove_partials(&path);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_setting_that_could_not_be_saved_is_not_in_force() {
        let mut settings = DesktopSettings::default();
        let off = |settings: &mut DesktopSettings| settings.close_to_tray_enabled = false;
        let full = change_settings(&mut settings, off, |changed| {
            assert!(!changed.close_to_tray_enabled);
            Err("no space left")
        });
        assert_eq!(full, Err("no space left"));
        assert!(settings.close_to_tray_enabled);
        change_settings(&mut settings, off, |_| Ok::<_, ()>(())).unwrap();
        assert!(!settings.close_to_tray_enabled);
    }

    #[test]
    fn a_page_that_ends_is_loaded_again_and_one_that_keeps_ending_less_often() {
        let start = Instant::now();
        let mut ends = PageEnds::default();
        let mut pause = |after: u64| ends.pause(start + Duration::from_secs(after)).as_secs();
        assert_eq!([pause(0), pause(1), pause(5)], [0, 2, 10]);
        assert_eq!([pause(20), pause(60)], [30, 30]);
        // One that ran well since is loaded again at once.
        assert_eq!(pause(200), 0);
    }

    #[test]
    fn the_sign_on_window_stops_where_the_homeserver_sends_it_back() {
        let back = Url::parse("http://127.0.0.1/dirac-sso/abc").unwrap();
        let returned =
            Url::parse("http://127.0.0.1/dirac-sso/abc?loginToken=a%20token&other=1").unwrap();
        assert_eq!(
            sso_return(&returned, &back),
            Some(Some("a token".to_owned()))
        );
        let without = Url::parse("http://127.0.0.1:80/dirac-sso/abc").unwrap();
        assert_eq!(sso_return(&without, &back), Some(None));
        for elsewhere in [
            "http://127.0.0.1/dirac-sso/abcd?loginToken=x",
            "http://127.0.0.1:8080/dirac-sso/abc?loginToken=x",
            "https://127.0.0.1/dirac-sso/abc?loginToken=x",
            "https://idp.example/login?next=http://127.0.0.1/dirac-sso/abc",
        ] {
            let url = Url::parse(elsewhere).unwrap();
            assert_eq!(sso_return(&url, &back), None, "{elsewhere}");
        }
    }
}
