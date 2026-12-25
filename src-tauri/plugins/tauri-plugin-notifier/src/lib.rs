//! Dirac's system notifications on Android and iOS, as the page sees them.
//!
//! The backend's notifier ([`dirac_host_tauri::notifier`]) shows what the
//! backend announces, through the Kotlin helper `DiracNotifications` in
//! this plugin's `android/` project. The page tells it the device's switches
//! and what is in front of the user, and asks it for a test notification;
//! the Kotlin plugin answers the rest: the permission, the state Settings
//! shows, the system's settings, and the taps on notifications. On iOS Rust
//! answers those too ([`dirac_host_tauri::notifier::ios`]).

use dirac_host_tauri::notifier::{self, Focus, Settings};
use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

fn notifier() -> Result<std::sync::Arc<notifier::Notifier>, String> {
    notifier::get().ok_or_else(|| "notifications have not started".to_owned())
}

/// The device's switches, and the accounts that stay quiet on it, which the
/// notifier keeps for when the page does not run.
#[tauri::command]
async fn set_settings(settings: Settings, quiet: Vec<String>) -> Result<(), String> {
    let notifier = notifier()?;
    notifier.set_quiet(quiet).await;
    notifier.set_settings(settings).await;
    // In force for this run either way; the page hears that a later run
    // may not know them.
    #[cfg(target_os = "ios")]
    notifier::ios::settings_changed().await;
    if notifier.settings_kept() {
        Ok(())
    } else {
        Err("the notification switches could not be kept for the next start".to_owned())
    }
}

/// What the page has in front of the user: no notification for it while the
/// app is on screen.
#[tauri::command]
fn set_focus(focus: Focus) -> Result<(), String> {
    notifier()?.set_focus(focus);
    Ok(())
}

/// Shows a notification that says notifications work.
#[tauri::command]
async fn test() -> Result<(), String> {
    notifier()?.test().await
}

/// What the Kotlin plugin answers on Android.
#[cfg(target_os = "ios")]
mod ios {
    use dirac_host_tauri::notifier::ios::{self, Permission, State, Tap};
    use serde::Serialize;

    /// The event that tells the page to take a tap.
    pub const TAPPED: &str = "notification-tap";

    #[derive(Serialize)]
    pub struct Asked {
        permission: Permission,
    }

    #[derive(Serialize)]
    pub struct Taken {
        #[serde(skip_serializing_if = "Option::is_none")]
        tap: Option<Tap>,
    }

    #[tauri::command]
    pub async fn state() -> State {
        ios::state().await
    }

    #[tauri::command]
    pub async fn request_permission() -> Asked {
        Asked {
            permission: ios::request_permission().await,
        }
    }

    #[tauri::command]
    pub fn open_settings() {
        ios::open_settings();
    }

    #[tauri::command]
    pub async fn take_tap() -> Taken {
        Taken {
            tap: ios::take_tap().await,
        }
    }
}

#[cfg(not(target_os = "ios"))]
fn commands<R: Runtime>() -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![set_settings, set_focus, test]
}

#[cfg(target_os = "ios")]
fn commands<R: Runtime>() -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        set_settings,
        set_focus,
        test,
        ios::state,
        ios::request_permission,
        ios::open_settings,
        ios::take_tap
    ]
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("notifier")
        .invoke_handler(commands())
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            {
                api.register_android_plugin("chat.dirac.notifications", "NotifierPlugin")?;
                notifier::start_android();
            }
            #[cfg(target_os = "ios")]
            {
                use tauri::Emitter;
                let app = app.clone();
                notifier::ios::start(move || {
                    let _ = app.emit(ios::TAPPED, ());
                });
            }
            let _ = app;
            #[cfg(not(target_os = "android"))]
            let _ = api;
            Ok(())
        })
        .build()
}
