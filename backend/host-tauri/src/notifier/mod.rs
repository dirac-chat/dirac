//! The app's own system notifications: a follower of the backend that knows
//! every signed-in account, its rooms, what the backend announces and which
//! invitations are new, and keeps a ledger of what it showed. Each platform
//! gives it an output: D-Bus on Linux (`src-tauri`), the app's Kotlin helper
//! on Android ([`android`]).

#[cfg(target_os = "android")]
pub mod android;

/// Starts the notifier of the Android app, once per process.
#[cfg(target_os = "android")]
pub fn start_android<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let _ = app;
}
