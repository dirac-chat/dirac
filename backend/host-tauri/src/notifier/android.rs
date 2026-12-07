//! The Android output: `chat.dirac.notifications.DiracNotifications`, called
//! over JNI with the application context.

use std::path::PathBuf;

use super::Connect;

/// Starts the notifier with the backend `connect` reaches, keeping its
/// ledger in `dir`. Once per process: a second call does nothing.
pub fn start(dir: PathBuf, connect: Connect) {
    let _ = (dir, connect);
}
