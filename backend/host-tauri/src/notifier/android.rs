//! The Android output: `chat.dirac.notifications.DiracNotifications`, called
//! over JNI with the application context.

use std::{future::Future, path::PathBuf, pin::Pin, sync::Arc};

use crate::{NativeConnection, protocol::Down};

/// What receives everything the backend sends the notifier.
pub type Sink = Arc<dyn Fn(Down) + Send + Sync>;

/// Makes a connection to the process's backend that sends to the sink.
pub type Connect = Box<
    dyn FnOnce(Sink) -> Pin<Box<dyn Future<Output = Result<NativeConnection, String>> + Send>>
        + Send,
>;

/// Starts the notifier with the backend `connect` reaches, keeping its
/// ledger in `dir`. Once per process: a second call does nothing.
pub fn start(dir: PathBuf, connect: Connect) {
    let _ = (dir, connect);
}
