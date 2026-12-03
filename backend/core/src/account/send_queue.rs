//! The account's send queue: what it sends waits in the account's stores
//! until the homeserver has it, across restarts.
//!
//! The SDK keeps the queue; this keeps it moving. At the start of a run the
//! queue is held while requests older than [`STALE_AFTER`] are dropped, and
//! until the run's first sync has been applied, so that what was queued in an
//! earlier run is sent with the rooms' current state (whether a room is
//! encrypted above all); then it is released, which also starts the rooms
//! nobody opens. A failure the SDK calls recoverable (no connection, a
//! homeserver that is down) stops a room's queue, and nothing in the SDK
//! starts it again: [`keep_going`] does, after a pause that grows while the
//! room keeps failing. When a session ends and the account stays, what was
//! queued is deleted, so that it never goes out in a later session.

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use futures_util::{StreamExt, stream::FuturesUnordered};
use matrix_sdk::{
    Client, Room,
    executor::spawn,
    ruma::{
        MilliSecondsSinceUnixEpoch, OwnedEventId, OwnedRoomId, OwnedTransactionId,
        api::error::ErrorKind,
    },
    send_queue::{LocalEcho, LocalEchoContent, RoomSendQueueUpdate},
    sleep::sleep,
};
use matrix_sdk_ui::sync_service::{State, SyncService};
use serde_json::Value;
use tokio::sync::broadcast::error::RecvError;

use dirac_protocol::{BackendError, ErrorCode};

use super::Active;
use crate::{error::Result, util::raw_value};

/// What may start the queue, and what may add to it.
#[derive(Default)]
pub(crate) struct Gate {
    /// Set once the run's first sync has been applied.
    released: AtomicBool,
    /// Set when the session ends: nothing is queued or started anymore.
    closed: AtomicBool,
    /// Held for reading while something is being queued, so that a purge
    /// waits for it and then finds it.
    queueing: tokio::sync::RwLock<()>,
    /// Wakes whoever waits for the queue to be released.
    changed: tokio::sync::Notify,
}

impl Gate {
    /// Whether a room's queue may be started.
    fn open(&self) -> bool {
        self.released.load(Ordering::SeqCst) && !self.closed.load(Ordering::SeqCst)
    }

    /// To hold while queueing something. Fails once the session is ending.
    pub(crate) async fn queueing(&self) -> Result<tokio::sync::RwLockReadGuard<'_, ()>> {
        let guard = self.queueing.read().await;
        if self.closed.load(Ordering::SeqCst) {
            return Err(BackendError::new(
                ErrorCode::Cancelled,
                "the session is ending",
            ));
        }
        Ok(guard)
    }

    /// Waits until the queue is released, for what goes out without the
    /// queue: a file uploaded straight away must wait for the run's first
    /// sync just as the queue does, or it could go up in plaintext to a room
    /// that turned encryption on while this device was away. Fails once the
    /// session is ending.
    pub(crate) async fn released(&self) -> Result<()> {
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if self.closed.load(Ordering::SeqCst) {
                return Err(BackendError::new(
                    ErrorCode::Cancelled,
                    "the session is ending",
                ));
            }
            if self.released.load(Ordering::SeqCst) {
                return Ok(());
            }
            changed.await;
        }
    }
}

/// Queued requests older than this are dropped at the next start instead of
/// being sent, as v1.9.x dropped its journal's.
pub(super) const STALE_AFTER: Duration = Duration::from_secs(7 * 24 * 60 * 60);

/// How long a room whose queue stopped on a recoverable failure waits before
/// it tries again, by how many times in a row it failed.
const PAUSES: [Duration; 4] = [
    Duration::from_secs(5),
    Duration::from_secs(10),
    Duration::from_secs(30),
    Duration::from_secs(60),
];

fn pause(failures: u32) -> Duration {
    PAUSES[(failures as usize).min(PAUSES.len() - 1)]
}

fn stale(created_at: MilliSecondsSinceUnixEpoch, now: MilliSecondsSinceUnixEpoch) -> bool {
    let age = u64::from(now.0).saturating_sub(u64::from(created_at.0));
    age > STALE_AFTER.as_millis() as u64
}

/// What a local echo shows, as JSON: the content that will be sent, with
/// the extra fields the SDK's typed content drops.
pub(super) fn echo_content(echo: &LocalEcho) -> Option<Value> {
    match &echo.content {
        LocalEchoContent::Event {
            serialized_event, ..
        } => raw_value(&serialized_event.clone().into_raw().0),
        _ => None,
    }
}

/// Holds the queue, drops what is stale, and returns what is left as the
/// content of each local echo by transaction ID. Runs before anything opens a
/// room's queue: a queue opened while the whole queue is enabled starts
/// sending at once.
pub(super) async fn prepare(client: &Client) -> Vec<(String, Value)> {
    let queue = client.send_queue();
    queue.set_enabled(false).await;
    queue.enable_upload_progress(true);

    let echoes = match queue.local_echoes().await {
        Ok(echoes) => echoes,
        Err(error) => {
            tracing::warn!(%error, "could not read the send queue");
            return Vec::new();
        }
    };
    let now = MilliSecondsSinceUnixEpoch::now();
    let mut kept = Vec::new();
    let mut dropped = 0;
    for echo in echoes.into_values().flatten() {
        let handle = match &echo.content {
            LocalEchoContent::Event { send_handle, .. }
            | LocalEchoContent::React { send_handle, .. }
            | LocalEchoContent::Redaction { send_handle, .. } => send_handle,
        };
        if stale(handle.created_at, now) {
            match handle.abort().await {
                Ok(_) => dropped += 1,
                Err(error) => tracing::warn!(%error, "could not drop a stale request"),
            }
        } else if let Some(content) = echo_content(&echo) {
            kept.push((echo.transaction_id.to_string(), content));
        }
    }
    if dropped > 0 {
        tracing::info!(dropped, "dropped queued requests older than seven days");
    }
    kept
}

/// Lets the queue send once the run's first sync has been applied. Until
/// then the SDK only knows the rooms' state as the last run left it, and
/// would, for instance, send a file in plaintext to a room that turned
/// encryption on meanwhile. Offline, the queue stays held, as it would be
/// anyway.
pub(super) async fn release(active: Arc<Active>) {
    active.first_sync().await;
    // The session may have ended meanwhile.
    let _queueing = active.queue_gate.queueing.read().await;
    if active.queue_gate.closed.load(Ordering::SeqCst) {
        return;
    }
    active.queue_gate.released.store(true, Ordering::SeqCst);
    active.queue_gate.changed.notify_waiters();
    active.client.send_queue().set_enabled(true).await;
}

/// Waits while the sync has no connection to the homeserver.
async fn online(sync: &SyncService) {
    let mut states = sync.state();
    loop {
        if !matches!(states.get(), State::Offline) {
            return;
        }
        if states.next().await.is_none() {
            return;
        }
    }
}

/// Sets `redactions` to the redactions the queue holds, by transaction.
async fn queued_redactions(
    queue: &matrix_sdk::send_queue::SendQueue,
    redactions: &mut HashMap<OwnedTransactionId, OwnedEventId>,
) {
    match queue.local_echoes().await {
        Ok(echoes) => {
            redactions.clear();
            for echo in echoes.into_values().flatten() {
                if let LocalEchoContent::Redaction { redacts, .. } = echo.content {
                    redactions.insert(echo.transaction_id, redacts);
                }
            }
        }
        Err(error) => tracing::warn!(%error, "could not read the send queue's redactions"),
    }
}

/// Starts each room's queue again after a recoverable failure stopped it,
/// keeps the content of local echoes for showing them, and takes what this
/// client redacts out of the search index once the homeserver accepts it.
/// Runs for as long as the account is logged in.
pub(super) async fn keep_going(active: Arc<Active>) {
    let queue = active.client.send_queue();
    let mut errors = queue.subscribe_errors();
    let mut updates = queue.subscribe();
    // Recoverable failures in a row, by room.
    let mut failures: HashMap<OwnedRoomId, u32> = HashMap::new();
    let mut waiting = FuturesUnordered::new();
    // The redactions queued, by transaction: what each removes. Those an
    // earlier run queued are read from the queue's store, after subscribing,
    // so that none is missed between the two.
    let mut redactions: HashMap<OwnedTransactionId, OwnedEventId> = HashMap::new();
    queued_redactions(&queue, &mut redactions).await;
    loop {
        tokio::select! {
            error = errors.recv() => match error {
                Ok(error) if error.is_recoverable => {
                    let count = failures.entry(error.room_id.clone()).or_default();
                    let delay = pause(*count);
                    *count = count.saturating_add(1);
                    tracing::info!(room_id = %error.room_id, ?delay, "the room's queue stopped; trying again later");
                    let sync = active.sync.clone();
                    let room_id = error.room_id;
                    waiting.push(async move {
                        sleep(delay).await;
                        online(&sync).await;
                        room_id
                    });
                }
                // A send refused because the account is no longer in the
                // room, on a homeserver that did not tell the sync.
                Ok(error) => {
                    if matches!(error.error.client_api_error_kind(), Some(ErrorKind::Forbidden)) {
                        active.check_in_background(&error.room_id);
                    }
                }
                Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => return,
            },
            update = updates.recv() => match update {
                Ok(update) => match update.update {
                    RoomSendQueueUpdate::NewLocalEvent(echo) => {
                        if let LocalEchoContent::Redaction { redacts, .. } = &echo.content {
                            redactions.insert(echo.transaction_id.clone(), redacts.clone());
                        }
                        if let Some(content) = echo_content(&echo) {
                            active.timelines.remember(echo.transaction_id.as_str(), content);
                        }
                    }
                    RoomSendQueueUpdate::CancelledLocalEvent { transaction_id } => {
                        redactions.remove(&transaction_id);
                    }
                    RoomSendQueueUpdate::ReplacedLocalEvent { transaction_id, new_content } => {
                        if let Some(content) = raw_value(&new_content.into_raw().0) {
                            active.timelines.remember(transaction_id.as_str(), content);
                        }
                    }
                    RoomSendQueueUpdate::SentEvent { transaction_id, .. } => {
                        failures.remove(&update.room_id);
                        if let Some(redacts) = redactions.remove(&transaction_id) {
                            let active = active.clone();
                            spawn(async move {
                                active
                                    .search_redacted_here(update.room_id.as_str(), redacts.as_str())
                                    .await;
                            });
                        }
                    }
                    _ => {}
                },
                // Updates were missed: the redactions still queued are read
                // again. One sent meanwhile is taken out when its own sync
                // brings it, as another device's would be.
                Err(RecvError::Lagged(_)) => {
                    queued_redactions(&queue, &mut redactions).await;
                }
                Err(RecvError::Closed) => return,
            },
            Some(room_id) = waiting.next() => {
                if active.queue_gate.open()
                    && let Some(room) = active.client.get_room(&room_id)
                {
                    room.send_queue().set_enabled(true);
                }
            }
        }
    }
}

/// Starts a room's queue again, for a retry the user asked for. Before the
/// queue is released, the release starts it.
pub(super) fn resume(gate: &Gate, room: &Room) {
    if gate.open() {
        room.send_queue().set_enabled(true);
    }
}

/// Deletes everything the account queued, the bytes of queued files
/// included, and stops the queue for good. For a session that ended while
/// the account stays: a later session on the same stores must not send any
/// of it.
///
/// Nothing is queued or started from here on, what is being queued is waited
/// for, and an upload in flight is stopped. An event in flight cannot be
/// called back: it goes out, and nothing queued after it does.
pub(super) async fn purge(client: &Client, gate: &Gate) {
    gate.closed.store(true, Ordering::SeqCst);
    gate.changed.notify_waiters();
    let _queueing = gate.queueing.write().await;
    match client.send_queue().clear().await {
        Ok(0) => {}
        Ok(purged) => tracing::info!(purged, "emptied the send queue of an ended session"),
        Err(error) => tracing::warn!(%error, "could not empty the send queue"),
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::UInt;

    use super::*;

    fn at(ms: u64) -> MilliSecondsSinceUnixEpoch {
        MilliSecondsSinceUnixEpoch(UInt::new(ms).unwrap())
    }

    #[test]
    fn requests_go_stale_after_seven_days() {
        let day = 24 * 60 * 60 * 1000;
        let now = at(100 * day);
        assert!(!stale(at(100 * day), now));
        assert!(!stale(at(93 * day), now));
        assert!(stale(at(93 * day - 1), now));
        // A clock that went back never makes a request stale.
        assert!(!stale(at(101 * day), now));
    }

    #[test]
    fn the_pause_grows_and_stops_growing() {
        assert_eq!(pause(0), Duration::from_secs(5));
        assert_eq!(pause(1), Duration::from_secs(10));
        assert_eq!(pause(3), Duration::from_secs(60));
        assert_eq!(pause(u32::MAX), Duration::from_secs(60));
    }
}
