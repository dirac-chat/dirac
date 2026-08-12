use notify_rust::Notification;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};
use tauri::{
    menu::{
        CheckMenuItem, CheckMenuItemBuilder, Menu, MenuItem, MenuItemBuilder, PredefinedMenuItem,
    },
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Emitter, Manager, State, Window, WindowEvent,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult};

const DESKTOP_SETTINGS_EVENT: &str = "desktop-settings-changed";
const DESKTOP_SETTINGS_FILE: &str = "desktop-settings.json";
const MAIN_WINDOW_LABEL: &str = "main";
const TRAY_ID: &str = "main";
const TRAY_TOGGLE_VISIBILITY_ID: &str = "tray-toggle-visibility";
const TRAY_CLOSE_TO_TRAY_ID: &str = "tray-close-to-tray";
const TRAY_QUIT_ID: &str = "tray-quit";
const TRAY_SHOW_LABEL: &str = "Show";
const TRAY_HIDE_LABEL: &str = "Hide to Tray";
const PROMPT_HIDE_LABEL: &str = "Hide to Tray";
const PROMPT_QUIT_LABEL: &str = "Quit";
const PROMPT_CANCEL_LABEL: &str = "Cancel";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopSettings {
    close_to_tray_enabled: bool,
    close_warning_seen: bool,
    close_to_tray_toast_seen: bool,
}

impl Default for DesktopSettings {
    fn default() -> Self {
        Self {
            close_to_tray_enabled: true,
            close_warning_seen: false,
            close_to_tray_toast_seen: false,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettingsPayload {
    close_to_tray_enabled: bool,
    tray_supported: bool,
}

impl DesktopSettingsPayload {
    fn from_settings(value: &DesktopSettings, tray_supported: bool) -> Self {
        Self {
            close_to_tray_enabled: value.close_to_tray_enabled,
            tray_supported,
        }
    }
}

pub struct DesktopState {
    settings: Mutex<DesktopSettings>,
    is_quitting: AtomicBool,
    close_prompt_open: AtomicBool,
    tray: Option<TrayState>,
}

struct TrayState {
    toggle_visibility_item: MenuItem<tauri::Wry>,
    close_to_tray_item: CheckMenuItem<tauri::Wry>,
}

impl DesktopState {
    fn tray_supported(&self) -> bool {
        self.tray.is_some()
    }
}

#[tauri::command]
pub fn get_desktop_settings(state: State<'_, DesktopState>) -> DesktopSettingsPayload {
    let settings = state.settings.lock().unwrap();
    DesktopSettingsPayload::from_settings(&settings, state.tray_supported())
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
pub fn set_unread_badge(app: AppHandle, unread: bool, ping: u32) -> Result<(), String> {
    apply_unread_badge(&app, unread, ping).map_err(|err| err.to_string())
}

pub fn setup(app: &mut App) -> tauri::Result<()> {
    let app_handle = app.handle().clone();
    let settings = load_settings(&app_handle)?;
    let tray = setup_tray(app, &app_handle, settings.close_to_tray_enabled);

    app.manage(DesktopState {
        settings: Mutex::new(settings),
        is_quitting: AtomicBool::new(false),
        close_prompt_open: AtomicBool::new(false),
        tray,
    });

    if let Err(err) = update_tray_toggle_visibility_label(&app_handle, true) {
        eprintln!("failed to set initial tray label: {err}");
    }

    Ok(())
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
        }
        return;
    }

    if event.id() == TRAY_QUIT_ID {
        request_app_exit(app, &state);
    }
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

    let Some(state) = window.app_handle().try_state::<DesktopState>() else {
        return;
    };

    if state.is_quitting.load(Ordering::SeqCst) {
        return;
    }

    if let WindowEvent::CloseRequested { api, .. } = event {
        api.prevent_close();

        let close_to_tray_enabled = state.tray_supported() && {
            let settings = state.settings.lock().unwrap();
            settings.close_to_tray_enabled
        };

        if !close_to_tray_enabled {
            request_app_exit(window.app_handle(), &state);
            return;
        }

        let warning_seen = {
            let settings = state.settings.lock().unwrap();
            settings.close_warning_seen
        };

        if warning_seen {
            if let Err(err) = hide_main_window(window.app_handle(), &state) {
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

        let app = window.app_handle().clone();
        std::thread::spawn(move || {
            let result = app
                .dialog()
                .message(
                    "Closing the window will keep Dirac running in the tray so you can reopen it quickly. You can change this later in Desktop settings.",
                )
                .title("Keep Dirac running in the background?")
                .kind(MessageDialogKind::Info)
                .buttons(MessageDialogButtons::YesNoCancelCustom(
                    PROMPT_HIDE_LABEL.to_string(),
                    PROMPT_QUIT_LABEL.to_string(),
                    PROMPT_CANCEL_LABEL.to_string(),
                ))
                .blocking_show_with_result();

            let Some(state) = app.try_state::<DesktopState>() else {
                return;
            };

            state.close_prompt_open.store(false, Ordering::SeqCst);

            match result {
                MessageDialogResult::Custom(choice) if choice == PROMPT_HIDE_LABEL => {
                    if let Err(err) = mark_close_warning_seen(&app, &state) {
                        eprintln!("failed to persist close warning state: {err}");
                    }

                    if let Err(err) = hide_main_window(&app, &state) {
                        eprintln!("failed to hide main window after close prompt: {err}");
                    }
                }
                MessageDialogResult::Custom(choice) if choice == PROMPT_QUIT_LABEL => {
                    if let Err(err) = mark_close_warning_seen(&app, &state) {
                        eprintln!("failed to persist close warning state: {err}");
                    }

                    request_app_exit(&app, &state);
                }
                _ => {}
            }
        });
    }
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

fn request_app_exit(app: &AppHandle, state: &DesktopState) {
    state.is_quitting.store(true, Ordering::SeqCst);
    app.exit(0);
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

    window.show()?;
    let _ = window.unminimize();
    window.set_focus()?;
    update_tray_toggle_visibility_label(app, true)
}

fn hide_main_window(app: &AppHandle, state: &DesktopState) -> tauri::Result<()> {
    let window = main_window(app)?;
    window.hide()?;

    #[cfg(target_os = "macos")]
    app.set_activation_policy(tauri::ActivationPolicy::Accessory)?;

    update_tray_toggle_visibility_label(app, false)?;
    maybe_show_close_to_tray_notification(app, state)
}

fn update_tray_toggle_visibility_label(app: &AppHandle, visible: bool) -> tauri::Result<()> {
    let state = app.state::<DesktopState>();
    let Some(tray) = &state.tray else {
        return Ok(());
    };

    tray.toggle_visibility_item
        .set_text(if visible { TRAY_HIDE_LABEL } else { TRAY_SHOW_LABEL })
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

    Ok(DesktopSettingsPayload::from_settings(
        &settings,
        state.tray_supported(),
    ))
}

fn mark_close_warning_seen(app: &AppHandle, state: &DesktopState) -> tauri::Result<()> {
    update_settings(app, state, |settings| {
        settings.close_warning_seen = true;
    })?;
    Ok(())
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

    update_settings(app, state, |settings| {
        settings.close_to_tray_toast_seen = true;
    })?;

    #[cfg(target_os = "macos")]
    {
        let _ = notify_rust::set_application(&app.config().identifier);
    }

    if let Err(err) = Notification::new()
        .summary("Dirac")
        .body("Dirac is still running in the tray.")
        .show()
    {
        eprintln!("failed to show close-to-tray notification: {err}");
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
    let settings = {
        let mut settings = state.settings.lock().unwrap();
        update(&mut settings);
        settings.clone()
    };

    save_settings(app, &settings)?;
    Ok(settings)
}

fn emit_desktop_settings(app: &AppHandle, settings: &DesktopSettings) -> tauri::Result<()> {
    let state = app.state::<DesktopState>();
    app.emit(
        DESKTOP_SETTINGS_EVENT,
        DesktopSettingsPayload::from_settings(settings, state.tray_supported()),
    )
}

fn load_settings(app: &AppHandle) -> tauri::Result<DesktopSettings> {
    let path = settings_path(app)?;

    match fs::read_to_string(path) {
        Ok(contents) => match serde_json::from_str(&contents) {
            Ok(settings) => Ok(settings),
            Err(err) => {
                eprintln!("failed to parse desktop settings, using defaults: {err}");
                Ok(DesktopSettings::default())
            }
        },
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(DesktopSettings::default()),
        Err(err) => Err(err.into()),
    }
}

fn save_settings(app: &AppHandle, settings: &DesktopSettings) -> tauri::Result<()> {
    let path = settings_path(app)?;
    let contents = serde_json::to_vec_pretty(settings)
        .map_err(|err| io::Error::new(io::ErrorKind::Other, err))?;
    fs::write(path, contents)?;
    Ok(())
}

fn settings_path(app: &AppHandle) -> tauri::Result<PathBuf> {
    let dir = app.path().app_config_dir()?;
    fs::create_dir_all(&dir)?;
    Ok(dir.join(DESKTOP_SETTINGS_FILE))
}

fn main_window(app: &AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    app.get_webview_window(MAIN_WINDOW_LABEL).ok_or_else(|| {
        io::Error::new(io::ErrorKind::NotFound, "main window not found").into()
    })
}

/// Reflect unread/ping state on the OS taskbar, dock, or tray — the desktop
/// counterpart of the browser favicon dot. `ping` is the mention/highlight
/// count; `unread` is true when any non-muted room has unread messages. Each
/// platform uses its native affordance: macOS a dock badge (a count for pings,
/// a dot for plain unreads), Windows a taskbar overlay icon, Linux a tray-icon
/// variant plus a Unity launcher count where the launcher supports it. Muted
/// rooms are already filtered out on the web side, so this honors the user's
/// notification settings.
fn apply_unread_badge(app: &AppHandle, unread: bool, ping: u32) -> tauri::Result<()> {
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
            window.set_badge_count(if ping > 0 { Some(i64::from(ping)) } else { None })?;
        }
    }

    // Tray-icon variant: the one indicator every platform can show. Windows and
    // Linux render the dot in full color. macOS menu-bar icons are template
    // images (recolored to match the light/dark menu bar), so the dot shows
    // there as a monochrome badge while the colored dock badge above carries the
    // red/count distinction. The macOS assets use clean alpha-only silhouettes
    // and detached status marks so template rendering stays legible at 18pt.
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let icon = if ping > 0 {
            #[cfg(target_os = "macos")]
            {
                Some(tauri::include_image!("icons/tray-macos-ping.png"))
            }
            #[cfg(not(target_os = "macos"))]
            {
                Some(tauri::include_image!("icons/tray-ping.png"))
            }
        } else if unread {
            #[cfg(target_os = "macos")]
            {
                Some(tauri::include_image!("icons/tray-macos-unread.png"))
            }
            #[cfg(not(target_os = "macos"))]
            {
                Some(tauri::include_image!("icons/tray-unread.png"))
            }
        } else {
            #[cfg(target_os = "macos")]
            {
                Some(tauri::include_image!("icons/tray-macos.png"))
            }
            #[cfg(not(target_os = "macos"))]
            {
                app.default_window_icon().cloned()
            }
        };
        tray.set_icon(icon)?;
        #[cfg(target_os = "macos")]
        tray.set_icon_as_template(true)?;
    }

    Ok(())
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
    let close_to_tray_item = CheckMenuItemBuilder::with_id(
        TRAY_CLOSE_TO_TRAY_ID,
        "Keep running when window is closed",
    )
    .checked(close_to_tray_enabled)
    .build(app)?;
    let quit_item = MenuItemBuilder::with_id(TRAY_QUIT_ID, "Quit").build(app)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let tray_menu = Menu::with_items(
        app,
        &[
            &toggle_visibility_item,
            &close_to_tray_item,
            &separator,
            &quit_item,
        ],
    )?;

    let mut tray_builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&tray_menu)
        .show_menu_on_left_click(false)
        .tooltip("Dirac");

    #[cfg(target_os = "macos")]
    {
        tray_builder = tray_builder
            .icon(tauri::include_image!("icons/tray-macos.png"))
            .icon_as_template(true);
    }

    #[cfg(not(target_os = "macos"))]
    if let Some(icon) = app.default_window_icon().cloned() {
        tray_builder = tray_builder.icon(icon);
    }

    tray_builder.build(app_handle)?;

    Ok(TrayState {
        toggle_visibility_item,
        close_to_tray_item,
    })
}
