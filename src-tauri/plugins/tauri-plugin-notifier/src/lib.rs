//! Dirac's system notifications on Android, as the page sees them.
//!
//! The backend's notifier ([`dirac_host_tauri::notifier`]) shows what the
//! backend announces, through the Kotlin helper `DiracNotifications` in
//! this plugin's `android/` project. The page tells it the device's switches
//! and what is in front of the user, and asks it for a test notification;
//! the Kotlin plugin answers the rest: the permission, the state Settings
//! shows, the system's settings, and the taps on notifications.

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

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("notifier")
        .invoke_handler(tauri::generate_handler![set_settings, set_focus, test])
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            {
                api.register_android_plugin("chat.dirac.notifications", "NotifierPlugin")?;
                notifier::start_android();
            }
            let _ = app;
            #[cfg(not(target_os = "android"))]
            let _ = api;
            Ok(())
        })
        .build()
}
