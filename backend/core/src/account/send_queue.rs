//! The account's send queue: what it sends waits in the account's stores
//! until the homeserver has it, across restarts.
//!
//! The SDK keeps the queue; this keeps it moving. At the start of a run the
//! queue is held while requests older than [`STALE_AFTER`] are dropped, then
//! released, which also starts the rooms nobody opens. A failure the SDK
//! calls recoverable (no connection, a homeserver that is down) stops a
//! room's queue, and nothing in the SDK starts it again: [`keep_going`] does,
//! after a pause that grows while the room keeps failing. When a session ends
//! and the account stays, what was queued is deleted, so that it never goes
//! out in a later session.

use std::{collections::HashMap, sync::Arc, time::Duration};

use futures_util::{StreamExt, stream::FuturesUnordered};
use matrix_sdk::{
    Client, Room,
    ruma::{MilliSecondsSinceUnixEpoch, OwnedRoomId},
    send_queue::{LocalEcho, LocalEchoContent, RoomSendQueueUpdate},
    sleep::sleep,
    store::{DependentQueuedRequestKind, QueuedRequestKind},
};
use matrix_sdk_ui::sync_service::{State, SyncService};
use serde_json::Value;
use tokio::sync::broadcast::error::RecvError;

use super::Active;
use crate::util::raw_value;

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

/// Lets the queue send.
pub(super) async fn release(client: &Client) {
    client.send_queue().set_enabled(true).await;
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

/// Starts each room's queue again after a recoverable failure stopped it,
/// and keeps the content of local echoes for showing them. Runs for as long
/// as the account is logged in.
pub(super) async fn keep_going(active: Arc<Active>) {
    let queue = active.client.send_queue();
    let mut errors = queue.subscribe_errors();
    let mut updates = queue.subscribe();
    // Recoverable failures in a row, by room.
    let mut failures: HashMap<OwnedRoomId, u32> = HashMap::new();
    let mut waiting = FuturesUnordered::new();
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
                Ok(_) | Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => return,
            },
            update = updates.recv() => match update {
                Ok(update) => match update.update {
                    RoomSendQueueUpdate::NewLocalEvent(echo) => {
                        if let Some(content) = echo_content(&echo) {
                            active.timelines.remember(echo.transaction_id.as_str(), content);
                        }
                    }
                    RoomSendQueueUpdate::ReplacedLocalEvent { transaction_id, new_content } => {
                        if let Some(content) = raw_value(&new_content.into_raw().0) {
                            active.timelines.remember(transaction_id.as_str(), content);
                        }
                    }
                    RoomSendQueueUpdate::SentEvent { .. } => {
                        failures.remove(&update.room_id);
                    }
                    _ => {}
                },
                Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => return,
            },
            Some(room_id) = waiting.next() => {
                if let Some(room) = active.client.get_room(&room_id) {
                    room.send_queue().set_enabled(true);
                }
            }
        }
    }
}

/// Starts a room's queue again, for a retry the user asked for.
pub(super) fn resume(room: &Room) {
    room.send_queue().set_enabled(true);
}

/// Deletes everything the account queued, the bytes of queued files
/// included, and stops the queue. For a session that ended while the account
/// stays: a later session on the same stores must not send any of it.
pub(super) async fn purge(client: &Client) {
    let queue = client.send_queue();
    queue.set_enabled(false).await;
    let store = client.state_store();
    let rooms = match store.load_rooms_with_unsent_requests().await {
        Ok(rooms) => rooms,
        Err(error) => {
            tracing::warn!(%error, "could not read the send queue to empty it");
            return;
        }
    };
    let media = client.media_store().lock().await;
    let mut purged = 0;
    for room_id in rooms {
        for request in store
            .load_send_queue_requests(&room_id)
            .await
            .unwrap_or_default()
        {
            if let (QueuedRequestKind::MediaUpload { cache_key, .. }, Ok(media)) =
                (&request.kind, &media)
                && let Err(error) = media.remove_media_content(cache_key).await
            {
                tracing::warn!(%error, "could not delete a queued file");
            }
            match store
                .remove_send_queue_request(&room_id, &request.transaction_id)
                .await
            {
                Ok(_) => purged += 1,
                Err(error) => tracing::warn!(%error, "could not delete a queued request"),
            }
        }
        for request in store
            .load_dependent_queued_requests(&room_id)
            .await
            .unwrap_or_default()
        {
            if let (DependentQueuedRequestKind::UploadFileOrThumbnail { cache_key, .. }, Ok(media)) =
                (&request.kind, &media)
                && let Err(error) = media.remove_media_content(cache_key).await
            {
                tracing::warn!(%error, "could not delete a queued file");
            }
            match store
                .remove_dependent_queued_request(&room_id, &request.own_transaction_id)
                .await
            {
                Ok(_) => purged += 1,
                Err(error) => tracing::warn!(%error, "could not delete a queued request"),
            }
        }
    }
    if purged > 0 {
        tracing::info!(purged, "emptied the send queue of an ended session");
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
