//! Clearing the account's cache (`account.clearCache`): what the account's
//! stores keep that the homeserver gives again is dropped, and the account
//! starts again on them and syncs from nothing, which brings it back.
//!
//! Dropped:
//! - where both sliding sync connections stand (the room list's and the
//!   encryption's), so that the next sync starts over (`SyncService::
//!   expire_sessions`), first of all;
//! - the event cache: every room's events, threads and pinned events;
//! - every room the state store holds, with its state, members, receipts,
//!   read markers, tags and other room account data, apart from a room with
//!   something waiting in the send queue, which stays as it is so that what
//!   waits goes out with the room's settings (its encryption above all) once
//!   the first sync is in;
//! - the media cache: avatars, thumbnails and files fetched before, apart
//!   from the files of uploads the send queue has not done;
//! - what the running client holds in memory, since it is replaced.
//!
//! Kept:
//! - the session: the stored tokens and the device, which is not signed out;
//! - the crypto store, whole: the device's keys and identity, cross-signing,
//!   the room keys it has, and where its to-device messages stand, so that
//!   none is read twice;
//! - the send queue: every request with its transaction, the requests that
//!   depend on them, and the files of uploads, which go out after the first
//!   sync as at any start;
//! - what the backend keeps in the state store under keys of its own (the
//!   search index's progress and picked rooms, recent emoji, an identity
//!   reset or a recovery key change under way, the rooms the account forgot)
//!   and the account's global account data, which the next sync replaces;
//! - the search index, and what the host keeps for the account (its unread
//!   rules, its call memberships).
//!
//! The UI keeps its own: drafts, the outbox's submissions not handed over
//! yet, and settings.

use std::collections::HashSet;

use matrix_sdk::{Client, ruma::OwnedRoomId};

use dirac_protocol::BackendError;

use crate::error::{Context, Result};

/// What a clear dropped and kept, as rooms.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Dropped {
    /// The rooms dropped from the state store.
    pub rooms: usize,
    /// The rooms kept for what waits in their send queue.
    pub kept: usize,
}

/// Drops what the stores of `client` keep that a sync brings back (see the
/// module). The client's sync and the account's tasks are stopped, and its
/// sync positions dropped already: a clear that stops part way leaves the
/// next sync to start from nothing all the same, and that brings back
/// whatever it dropped.
pub(super) async fn drop_rebuildable(client: &Client) -> Result<Dropped> {
    match client.event_cache() {
        // Its rooms in memory are emptied with the store.
        Some(cache) => cache
            .clear_all_rooms()
            .await
            .map_err(|e| BackendError::internal(format!("emptying the event cache: {e}")))?,
        None => {
            use matrix_sdk_base::event_cache::store::EventCacheStoreLockState;
            let store = match client.event_cache_store().lock().await {
                Ok(
                    EventCacheStoreLockState::Clean(store) | EventCacheStoreLockState::Dirty(store),
                ) => store,
                Err(e) => {
                    return Err(BackendError::internal(format!(
                        "opening the event cache: {e}"
                    )));
                }
            };
            store
                .clear_all_events(None)
                .await
                .map_err(|e| BackendError::internal(format!("emptying the event cache: {e}")))?;
        }
    }

    let store = client.state_store();
    let mut queued: HashSet<OwnedRoomId> = store
        .load_rooms_with_unsent_requests()
        .await
        .context("reading the send queue")?
        .into_iter()
        .collect();
    let mut rooms = Vec::new();
    for room in client.rooms() {
        let room_id = room.room_id().to_owned();
        if queued.contains(&room_id) {
            continue;
        }
        // A request that waits on another (an event waiting on its upload)
        // keeps its room too.
        if !store
            .load_dependent_queued_requests(&room_id)
            .await
            .context("reading the send queue")?
            .is_empty()
        {
            queued.insert(room_id);
            continue;
        }
        rooms.push(room_id);
    }
    store
        .remove_rooms(&rooms)
        .await
        .context("dropping the rooms")?;

    client
        .media_store()
        .lock()
        .await
        .map_err(|e| BackendError::internal(format!("opening the media store: {e}")))?
        .remove_unpinned_media_content()
        .await
        .map_err(|e| BackendError::internal(format!("emptying the media cache: {e}")))?;

    Ok(Dropped {
        rooms: rooms.len(),
        kept: queued.len(),
    })
}

/// How long a clear waits for the client it replaces to be gone, the stores
/// let go of with it, before it opens them again.
pub(super) const GONE_PATIENCE: std::time::Duration = std::time::Duration::from_secs(10);

/// Waits for the client behind `weak` to be gone, for [`GONE_PATIENCE`] at
/// most, and says whether it is. Something the SDK had under way when the
/// account stopped (a request in flight) can hold it a moment longer.
pub(super) async fn gone(weak: &matrix_sdk::WeakClient) -> bool {
    let let_go = async {
        while weak.get().is_some() {
            matrix_sdk::sleep::sleep(std::time::Duration::from_millis(50)).await;
        }
    };
    matrix_sdk::timeout::timeout(let_go, GONE_PATIENCE)
        .await
        .is_ok()
}

#[cfg(all(test, not(target_family = "wasm")))]
mod tests {
    use matrix_sdk::{
        deserialized_responses::TimelineEvent,
        media::{MediaFormat, MediaRequestParameters},
        ruma::{
            MilliSecondsSinceUnixEpoch, OwnedEventId, OwnedMxcUri, RoomId, TransactionId,
            events::room::MediaSource, serde::Raw,
        },
    };
    use matrix_sdk_base::{
        event_cache::store::EventCacheStoreLockState,
        linked_chunk::{ChunkIdentifier, LinkedChunkId, Position, Update},
        media::store::IgnoreMediaRetentionPolicy,
        store::QueuedRequestKind,
    };
    use serde_json::json;

    use crate::account::{Phase, auth::tests::signed_in};

    const HALL: &str = "!hall:example.org";
    const WAITING: &str = "!waiting:example.org";

    /// The last chunk of the room's events that the event cache stored.
    async fn chunk_of(
        client: &matrix_sdk::Client,
        room: &RoomId,
    ) -> Option<
        matrix_sdk_base::linked_chunk::RawChunk<TimelineEvent, matrix_sdk_base::event_cache::Gap>,
    > {
        let Ok(EventCacheStoreLockState::Clean(store) | EventCacheStoreLockState::Dirty(store)) =
            client.event_cache_store().lock().await
        else {
            panic!("the event cache store");
        };
        store
            .load_last_chunk(LinkedChunkId::Room(room))
            .await
            .unwrap()
            .0
    }

    fn file(uri: &str) -> MediaRequestParameters {
        MediaRequestParameters {
            source: MediaSource::Plain(OwnedMxcUri::from(uri)),
            format: MediaFormat::File,
        }
    }

    /// A clear drops the rooms, the event cache and the media cache, and
    /// starts the account again on the same device with its keys, what it
    /// keeps of its own, and what waits in its send queue, with the room it
    /// waits in. The old client is gone before its stores open again: none
    /// of what the account ran holds it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_cleared_cache_keeps_the_session_the_keys_and_the_queue() {
        let (account, active, dir, _) = signed_in(|received| {
            (received.method == "POST" && received.path.contains("/join")).then(|| {
                let room = if received.path.contains("waiting") {
                    WAITING
                } else {
                    HALL
                };
                (200, json!({ "room_id": room }))
            })
        })
        .await;
        let client = active.client.clone();
        let hall = RoomId::parse(HALL).unwrap();
        let waiting = RoomId::parse(WAITING).unwrap();
        client
            .join_room_by_id(&hall)
            .await
            .expect("joined the hall");
        client
            .join_room_by_id(&waiting)
            .await
            .expect("joined the other room");
        let device = client.device_id().unwrap().to_owned();
        let identity = client.encryption().ed25519_key().await.expect("keys");

        let store = client.state_store();
        store
            .set_custom_value(b"dirac.test.kept", b"kept".to_vec())
            .await
            .unwrap();
        store
            .save_send_queue_request(
                &waiting,
                TransactionId::new(),
                MilliSecondsSinceUnixEpoch::now(),
                QueuedRequestKind::Redaction {
                    redacts: OwnedEventId::try_from("$gone").unwrap(),
                    reason: None,
                },
                0,
            )
            .await
            .unwrap();
        let queued_file = file("mxc://send-queue.localhost/queued");
        let cached_file = file("mxc://example.org/avatar");
        {
            let media = client.media_store().lock().await.unwrap();
            media
                .add_media_content(
                    &queued_file,
                    b"queued".to_vec(),
                    IgnoreMediaRetentionPolicy::Yes,
                )
                .await
                .unwrap();
            media
                .add_media_content(
                    &cached_file,
                    b"cached".to_vec(),
                    IgnoreMediaRetentionPolicy::No,
                )
                .await
                .unwrap();
        }
        {
            let Ok(EventCacheStoreLockState::Clean(store) | EventCacheStoreLockState::Dirty(store)) =
                client.event_cache_store().lock().await
            else {
                panic!("the event cache store");
            };
            let event = TimelineEvent::from_plaintext(
                Raw::from_json_string(
                    json!({
                        "type": "m.room.message",
                        "event_id": "$said",
                        "sender": "@someone:example.org",
                        "origin_server_ts": 1,
                        "content": { "msgtype": "m.text", "body": "said before" },
                    })
                    .to_string(),
                )
                .unwrap(),
            );
            store
                .handle_linked_chunk_updates(
                    LinkedChunkId::Room(&hall),
                    vec![
                        Update::NewItemsChunk {
                            previous: None,
                            new: ChunkIdentifier::new(0),
                            next: None,
                        },
                        Update::PushItems {
                            at: Position::new(ChunkIdentifier::new(0), 0),
                            items: vec![event],
                        },
                    ],
                )
                .await
                .unwrap();
        }
        assert!(
            chunk_of(&client, &hall).await.is_some(),
            "the event was cached"
        );
        drop(client);
        drop(active);

        let gone = account.inner.clear_cache().await.expect("cleared");
        assert!(gone, "the old client was still held");

        let Phase::Active(active) = account.inner.phase.borrow().clone() else {
            panic!("the account is not running again");
        };
        let client = active.client.clone();
        assert_eq!(client.device_id(), Some(&*device), "another device");
        assert_eq!(client.encryption().ed25519_key().await, Some(identity));
        assert!(client.get_room(&hall).is_none(), "the hall was kept");
        assert!(client.get_room(&waiting).is_some(), "the waiting room went");
        let store = client.state_store();
        assert_eq!(
            store
                .load_send_queue_requests(&waiting)
                .await
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            store.get_custom_value(b"dirac.test.kept").await.unwrap(),
            Some(b"kept".to_vec())
        );
        {
            let media = client.media_store().lock().await.unwrap();
            assert!(
                media
                    .get_media_content(&queued_file)
                    .await
                    .unwrap()
                    .is_some()
            );
            assert!(
                media
                    .get_media_content(&cached_file)
                    .await
                    .unwrap()
                    .is_none()
            );
        }
        assert!(
            chunk_of(&client, &hall).await.is_none(),
            "the event cache was kept"
        );

        drop(client);
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
