//! Clearing the account's cache (`account.clearCache`): what the account's
//! stores keep that the homeserver gives again is dropped, and the account
//! starts again on them and syncs from nothing, which brings it back.
//!
//! A clear is one sequence that can stop at any step (`Inner::clear_cache`):
//! the account's sync, calls, commands and tasks stop and are waited for,
//! until nothing but the clear holds the old client, so that nothing writes
//! to the stores or refreshes the session meanwhile. The session as it then
//! stands is stored, and a mark that a clear is under way ([`clearing_key`]):
//! that is the point of no return. Before it, a step that fails leaves
//! everything as it was and the account running, and the user hears why.
//! After it, a client that is the stores' only user drops what follows and
//! checks it is gone, the account starts on it, and the mark goes. A clear
//! that stops after the mark (the app quit, a step failed) is finished by
//! the next start of the account, or by asking again.
//!
//! Dropped:
//! - the event cache: every room's events, threads and pinned events, with
//!   what was known of the threads;
//! - every room the state store holds, with its state, members, receipts,
//!   read markers, tags and other room account data, apart from a room with
//!   something waiting in the send queue, which stays as it is so that what
//!   waits goes out with the room's settings (its encryption above all) once
//!   the first sync is in;
//! - the media cache: every file and picture fetched before, all formats,
//!   but the files the send queue has still to upload;
//! - what the pre-fetch keeps for the account (on a host that pre-fetches):
//!   its files and pictures, the thumbnails made of them and the marks of
//!   pictures none could be made of; its settings and rooms' choices stay;
//! - where both sliding sync connections stand (the room list's and the
//!   encryption's), so that the next sync starts over;
//! - the room list a browser's page shows before the backend runs
//!   (`first_screen`), before anything else and before the mark;
//! - what the running client holds in memory, since it is replaced.
//!
//! Kept:
//! - the session: the stored tokens and the device, which is not signed out;
//! - the crypto store, whole: the device's keys and identity, cross-signing,
//!   the room keys it has, and where its to-device messages stand, so that
//!   none is read twice;
//! - the send queue: every request with its transaction, the requests that
//!   depend on them, and the files of uploads, which go out after the first
//!   sync as at any start (the media cache keeps those apart from the rest:
//!   the send queue pins them until they are uploaded, and once uploaded the
//!   message waiting on them needs only their address);
//! - what the backend keeps in the state store under keys of its own (the
//!   search index's progress and picked rooms, recent emoji, an identity
//!   reset or a recovery key change under way, the rooms the account forgot)
//!   and the account's global account data, which the next sync replaces;
//! - the search index, and what the host keeps for the account (its unread
//!   rules, its call memberships).
//!
//! The UI keeps its own: drafts, files staged in the composer, the outbox's
//! submissions, and settings. The page is not reloaded for a clear.

use std::collections::HashSet;

use matrix_sdk::{Client, ruma::OwnedRoomId};
use matrix_sdk_base::store::RoomLoadSettings;

use dirac_protocol::BackendError;

use crate::error::{Context, Result};

/// Set from the point of no return of a clear of the slot's cache until the
/// account runs on the cleared stores: the next start, or the next ask,
/// finishes the clear first.
pub(super) fn clearing_key(slot: &str) -> String {
    format!("clearing/{slot}")
}

/// What a clear dropped and kept, as rooms.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Dropped {
    /// The rooms dropped from the state store.
    pub rooms: usize,
    /// The rooms kept for what waits in their send queue.
    pub kept: HashSet<OwnedRoomId>,
}

/// Drops the event cache, the media cache but the files of unsent uploads,
/// and the rooms from the stores of `client`, which
/// has not restored its session yet, so that it loads none of what goes, and
/// is the stores' only user. Run again on stores it went through already, it
/// finds nothing more to drop.
pub(super) async fn drop_rooms(client: &Client) -> Result<Dropped> {
    {
        use matrix_sdk_base::event_cache::store::EventCacheStoreLockState;
        let store = match client.event_cache_store().lock().await {
            Ok(EventCacheStoreLockState::Clean(store) | EventCacheStoreLockState::Dirty(store)) => {
                store
            }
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
    // What the send queue has still to upload is pinned, and stays.
    client
        .media_store()
        .lock()
        .await
        .map_err(|e| BackendError::internal(format!("opening the media cache: {e}")))?
        .remove_unpinned_media_content()
        .await
        .map_err(|e| BackendError::internal(format!("emptying the media cache: {e}")))?;

    let store = client.state_store();
    // Read with nothing else on the stores: no request can be queued between
    // this and the rooms' removal.
    let mut kept: HashSet<OwnedRoomId> = store
        .load_rooms_with_unsent_requests()
        .await
        .context("reading the send queue")?
        .into_iter()
        .collect();
    let mut rooms = Vec::new();
    for info in store
        .get_room_infos(&RoomLoadSettings::All)
        .await
        .context("reading the rooms")?
    {
        let room_id = info.room_id().to_owned();
        if kept.contains(&room_id) {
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
            kept.insert(room_id);
            continue;
        }
        rooms.push(room_id);
    }
    store
        .remove_rooms(&rooms)
        .await
        .context("dropping the rooms")?;
    Ok(Dropped {
        rooms: rooms.len(),
        kept,
    })
}

/// Drops where both sliding sync connections of `client` stand, once its
/// session is restored: the next sync starts over. Fails when that could not
/// be stored.
pub(super) async fn drop_positions(client: &Client) -> Result<()> {
    #[cfg(test)]
    hooks::failing(client, b"positions").await?;
    let sync = matrix_sdk_ui::sync_service::SyncService::builder(client.clone())
        .with_offline_mode()
        .build()
        .await
        .context("setting up sync")?;
    sync.try_expire_sessions()
        .await
        .map_err(|e| BackendError::internal(format!("dropping where the sync stands: {e}")))
}

/// Checks that the stores of `client` hold no room but `kept`, and no event
/// of the rooms that went.
pub(super) async fn check(client: &Client, kept: &HashSet<OwnedRoomId>) -> Result<()> {
    #[cfg(test)]
    hooks::failing(client, b"check").await?;
    let left = client
        .state_store()
        .get_room_infos(&RoomLoadSettings::All)
        .await
        .context("reading the rooms")?
        .into_iter()
        .filter(|info| !kept.contains(info.room_id()))
        .count();
    if left > 0 {
        return Err(BackendError::internal(format!(
            "{left} rooms were still stored after they were dropped"
        )));
    }
    if client
        .rooms()
        .iter()
        .any(|room| !kept.contains(room.room_id()))
    {
        return Err(BackendError::internal(
            "a room dropped was still open after it was dropped",
        ));
    }
    Ok(())
}

/// How long a clear waits for the homeserver to answer whether it can be
/// reached, before it drops anything.
pub(super) const REACH_PATIENCE: std::time::Duration = std::time::Duration::from_secs(15);

#[cfg(test)]
tokio::task_local! {
    /// What a test sets in place of [`REACH_PATIENCE`] for the clears it
    /// runs, to see one given up without waiting as long.
    pub(super) static TEST_REACH_PATIENCE: std::time::Duration;
}

/// [`REACH_PATIENCE`], or what the test running sets in its place.
pub(super) fn reach_patience() -> std::time::Duration {
    #[cfg(test)]
    return TEST_REACH_PATIENCE
        .try_with(|patience| *patience)
        .unwrap_or(REACH_PATIENCE);
    #[cfg(not(test))]
    REACH_PATIENCE
}

/// How long a clear waits for the account's commands that run on the old
/// client to finish before it stops them.
pub(super) const COMMANDS_PATIENCE: std::time::Duration = std::time::Duration::from_secs(10);

/// How long a clear waits for the client it replaces to be held by nothing
/// but itself.
pub(super) const ALONE_PATIENCE: std::time::Duration = std::time::Duration::from_secs(20);

/// How long of that a request the homeserver has waits for its answer. What
/// the send queue was sending stays queued without it, and goes out again
/// under the same transaction ID, which the homeserver takes once.
#[cfg(not(test))]
const ANSWER_PATIENCE: std::time::Duration = std::time::Duration::from_secs(10);
#[cfg(test)]
const ANSWER_PATIENCE: std::time::Duration = std::time::Duration::from_millis(500);

/// Set in the state store once `sweep_sent_files` went through.
#[cfg(any(test, target_family = "wasm"))]
const SENT_FILES_SWEPT: &[u8] = b"dirac.sent-files-swept";

/// Deletes, once for each account's stores, the copies of sent files that
/// earlier versions left in a browser's media store. Nothing there is read
/// in a browser but what the send queue has still to upload, which is
/// pinned, and stays.
#[cfg(any(test, target_family = "wasm"))]
pub(super) async fn sweep_sent_files(client: &Client) -> Result<()> {
    let store = client.state_store();
    if store
        .get_custom_value(SENT_FILES_SWEPT)
        .await
        .context("reading whether the sent files were swept")?
        .is_some()
    {
        return Ok(());
    }
    client
        .media_store()
        .lock()
        .await
        .map_err(|e| BackendError::internal(format!("opening the media cache: {e}")))?
        .remove_unpinned_media_content()
        .await
        .map_err(|e| BackendError::internal(format!("sweeping the sent files: {e}")))?;
    store
        .set_custom_value(SENT_FILES_SWEPT, b"1".to_vec())
        .await
        .context("recording that the sent files were swept")?;
    Ok(())
}

/// Waits until nothing but `client` itself holds the client, for
/// [`ALONE_PATIENCE`] at most, and says whether it came to that. Something
/// the SDK had under way when the account stopped (a request in flight, a
/// write to the stores) holds it until it is done. A request refused for now
/// is not sent again, and one that gets no answer is given up after
/// [`ANSWER_PATIENCE`]; should the client be used on, its requests are to be
/// resumed (`HttpClient::resume_requests`). Once alone, nothing makes
/// a request with it, so none refreshes the session's tokens, and nothing
/// writes to its stores.
pub(super) async fn alone(client: &Client) -> bool {
    client.http_client().end_requests(ANSWER_PATIENCE);
    let_go(client, ALONE_PATIENCE).await
}

/// Waits until nothing but `client` itself holds the client, for `patience`
/// at most, and says whether it came to that. Its requests are to be ending
/// already (`HttpClient::end_requests`).
pub(super) async fn let_go(client: &Client, patience: std::time::Duration) -> bool {
    let weak = client.downgrade();
    let step = std::time::Duration::from_millis(if cfg!(test) { 20 } else { 50 });
    let let_go = async {
        while weak.strong_count() > 1 {
            matrix_sdk::sleep::sleep(step).await;
        }
    };
    let alone = matrix_sdk::timeout::timeout(let_go, patience).await.is_ok();
    if !alone {
        let holders = weak.strong_count().saturating_sub(1);
        tracing::warn!(holders, "the client is still in use");
    }
    alone
}

/// What a test sets to make a step of a clear fail.
#[cfg(test)]
pub(super) mod hooks {
    use matrix_sdk::Client;

    use dirac_protocol::BackendError;

    use crate::error::{Context, Result};

    /// The state store key a test sets to the name of the step to fail.
    pub const FAIL: &[u8] = b"dirac.test.fail-clear";

    /// Fails when the test asked `step` to fail.
    pub async fn failing(client: &Client, step: &[u8]) -> Result<()> {
        let asked = client
            .state_store()
            .get_custom_value(FAIL)
            .await
            .context("reading what the test asked")?;
        if asked.as_deref() == Some(step) {
            // Once: asked again, the clear goes through.
            client
                .state_store()
                .remove_custom_value(FAIL)
                .await
                .context("reading what the test asked")?;
            return Err(BackendError::internal(format!(
                "the step {} failed, as the test asked",
                String::from_utf8_lossy(step)
            )));
        }
        Ok(())
    }
}

#[cfg(all(test, not(target_family = "wasm")))]
mod tests {
    use std::sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    };

    use matrix_sdk::{
        deserialized_responses::TimelineEvent,
        media::{MediaFormat, MediaRequestParameters, MediaThumbnailSettings},
        ruma::{
            MilliSecondsSinceUnixEpoch, OwnedMxcUri, RoomId, TransactionId, event_id,
            events::room::{MediaSource, message::RoomMessageEventContent},
            serde::Raw,
            uint,
        },
    };
    use matrix_sdk_base::{
        event_cache::store::EventCacheStoreLockState,
        linked_chunk::{ChunkIdentifier, LinkedChunkId, Position, Update},
        media::store::IgnoreMediaRetentionPolicy,
        store::{QueuedRequestKind, SerializableEventContent},
    };
    use serde_json::{Value, json};

    use dirac_protocol::{ErrorCode, accounts::Attention};

    use crate::account::{
        Active, Phase,
        auth::tests::{restarted, signed_in, signed_in_asking},
        fake,
    };

    const HALL: &str = "!hall:example.org";
    const WAITING: &str = "!waiting:example.org";

    /// Answers the joins of the two rooms.
    fn joins(received: &fake::Received) -> Option<(u16, Value)> {
        (received.method == "POST" && received.path.contains("/join")).then(|| {
            let room = if received.path.contains("waiting") {
                WAITING
            } else {
                HALL
            };
            (200, json!({ "room_id": room }))
        })
    }

    /// The account in the hall and the other room, with an event cached in
    /// the hall and a request queued in the other room.
    async fn in_two_rooms(active: &Active) {
        let client = &active.client;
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
        queue_in(client, &waiting).await;
        cache_in(client, &hall).await;
    }

    /// A message: it stays queued also once the homeserver refuses it, as this
    /// one does.
    async fn queue_in(client: &matrix_sdk::Client, room: &RoomId) {
        let content = RoomMessageEventContent::text_plain("not sent yet").into();
        let content = SerializableEventContent::new(&content).unwrap();
        client
            .state_store()
            .save_send_queue_request(
                room,
                TransactionId::new(),
                MilliSecondsSinceUnixEpoch::now(),
                QueuedRequestKind::from(content),
                0,
            )
            .await
            .unwrap();
    }

    async fn cache_in(client: &matrix_sdk::Client, room: &RoomId) {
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
                LinkedChunkId::Room(room),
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
        // What is known of a thread in the room.
        store
            .load_thread_info(room, event_id!("$root"), true)
            .await
            .unwrap();
    }

    /// Whether the event cache has the room's events, and what is known of
    /// its thread.
    async fn cached(client: &matrix_sdk::Client, room: &RoomId) -> (bool, bool) {
        let Ok(EventCacheStoreLockState::Clean(store) | EventCacheStoreLockState::Dirty(store)) =
            client.event_cache_store().lock().await
        else {
            panic!("the event cache store");
        };
        let events = store
            .load_last_chunk(LinkedChunkId::Room(room))
            .await
            .unwrap()
            .0
            .is_some();
        let thread = store
            .load_thread_info(room, event_id!("$root"), false)
            .await
            .unwrap()
            .is_some();
        (events, thread)
    }

    fn active_of(account: &crate::AccountBackend) -> Arc<Active> {
        let Phase::Active(active) = account.inner.phase.borrow().clone() else {
            panic!("the account is not running");
        };
        active
    }

    async fn marked(account: &crate::AccountBackend) -> bool {
        account
            .inner
            .host
            .load(&super::clearing_key("slot"))
            .await
            .unwrap()
            .is_some()
    }

    fn file(uri: &str) -> MediaRequestParameters {
        MediaRequestParameters {
            source: MediaSource::Plain(OwnedMxcUri::from(uri)),
            format: MediaFormat::File,
        }
    }

    /// The sweep of sent files takes what no upload waits for, once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sent_files_are_swept_once_and_unsent_ones_stay() {
        let (account, active, dir, _) = signed_in(joins).await;
        let client = active.client.clone();
        drop(active);
        let sent = file("mxc://example.org/sent");
        let unsent = file("mxc://send-queue.localhost/unsent");
        let later = file("mxc://example.org/later");
        let add = async |request: &MediaRequestParameters, pinned| {
            let media = client.media_store().lock().await.unwrap();
            media
                .add_media_content(request, b"bytes".to_vec(), pinned)
                .await
                .unwrap();
        };
        let kept = async |request: &MediaRequestParameters| {
            let media = client.media_store().lock().await.unwrap();
            media.get_media_content(request).await.unwrap().is_some()
        };
        add(&sent, IgnoreMediaRetentionPolicy::No).await;
        add(&unsent, IgnoreMediaRetentionPolicy::Yes).await;
        super::sweep_sent_files(&client).await.unwrap();
        assert!(!kept(&sent).await, "a sent file was kept");
        assert!(kept(&unsent).await, "the file of an unsent message went");
        add(&later, IgnoreMediaRetentionPolicy::No).await;
        super::sweep_sent_files(&client).await.unwrap();
        assert!(kept(&later).await, "swept a second time");
        drop(client);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A clear drops the rooms, the event cache with what was known of
    /// threads, and the media cache, and starts the account again on the
    /// same device with its keys, what it keeps of its own, and what waits in
    /// its send queue, with the room it waits in and the files it has still
    /// to upload. The mark of the clear goes.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_cleared_cache_drops_the_media_and_keeps_the_session_the_keys_and_the_queue() {
        let (account, active, dir, _) = signed_in(joins).await;
        in_two_rooms(&active).await;
        let client = active.client.clone();
        let hall = RoomId::parse(HALL).unwrap();
        let waiting = RoomId::parse(WAITING).unwrap();
        let device = client.device_id().unwrap().to_owned();
        let identity = client.encryption().ed25519_key().await.expect("keys");
        client
            .state_store()
            .set_custom_value(b"dirac.test.kept", b"kept".to_vec())
            .await
            .unwrap();
        let cached_file = file("mxc://example.org/picture");
        let cached_thumbnail = MediaRequestParameters {
            source: cached_file.source.clone(),
            format: MediaFormat::Thumbnail(MediaThumbnailSettings::new(uint!(32), uint!(32))),
        };
        // Where the send queue keeps a file it has still to upload: kept out
        // of the retention policy until it is sent.
        let unsent_file = file("mxc://send-queue.localhost/unsent");
        {
            let media = client.media_store().lock().await.unwrap();
            for (request, pinned) in [
                (&cached_file, IgnoreMediaRetentionPolicy::No),
                (&cached_thumbnail, IgnoreMediaRetentionPolicy::No),
                (&unsent_file, IgnoreMediaRetentionPolicy::Yes),
            ] {
                media
                    .add_media_content(request, b"bytes".to_vec(), pinned)
                    .await
                    .unwrap();
            }
        }
        assert_eq!(cached(&client, &hall).await, (true, true));
        // What a page would show first of these rooms.
        let first_screen = account.inner.host.store_location(
            &account.inner.slot,
            crate::host::Stores::named(active.stores.as_deref()),
        );
        crate::host::first_screens::change(&first_screen, |kept| kept.head = "{}".into());
        drop(client);
        drop(active);

        account.inner.clear_cache().await.expect("cleared");
        assert!(crate::host::first_screens::of(&first_screen).is_none());

        let client = active_of(&account).client.clone();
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
            for request in [&cached_file, &cached_thumbnail] {
                assert!(
                    media.get_media_content(request).await.unwrap().is_none(),
                    "the media cache was kept: {:?}",
                    request.format
                );
            }
            assert!(
                media
                    .get_media_content(&unsent_file)
                    .await
                    .unwrap()
                    .is_some(),
                "the file of an unsent message went"
            );
        }
        assert_eq!(
            cached(&client, &hall).await,
            (false, false),
            "the event cache or what was known of the thread was kept"
        );
        assert!(!marked(&account).await, "the clear is still marked");

        drop(client);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A clear refused before anything stopped (the homeserver cannot be
    /// reached) drops nothing and leaves the account running.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_clear_that_cannot_reach_the_homeserver_drops_nothing() {
        // Once away, the homeserver answers whether it can be reached only
        // after the clear has given up on it.
        let away = Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));
        let gate = away.clone();
        let (account, active, dir, _) = signed_in(move |received| {
            if received.path.ends_with("/account/whoami") {
                let (away, back) = &*gate;
                let _back = back.wait_while(away.lock().unwrap(), |away| *away).unwrap();
            }
            joins(received)
        })
        .await;
        in_two_rooms(&active).await;
        let hall = RoomId::parse(HALL).unwrap();
        drop(active);
        *away.0.lock().unwrap() = true;

        let error = super::TEST_REACH_PATIENCE
            .scope(std::time::Duration::from_millis(200), async {
                account.inner.clear_cache().await.expect_err("cleared")
            })
            .await;
        *away.0.lock().unwrap() = false;
        away.1.notify_all();
        assert_eq!(error.code, ErrorCode::Network);

        let active = active_of(&account);
        assert!(active.client.get_room(&hall).is_some(), "the hall went");
        assert_eq!(cached(&active.client, &hall).await, (true, true));
        assert!(!marked(&account).await, "a clear is marked");
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A clear that stopped past its point of no return (the app was quit
    /// with the rooms half dropped) is finished by the next start, before the
    /// account runs: the rooms and events go, the queue and session stay.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_clear_stopped_part_way_is_finished_at_the_next_start() {
        let (account, active, dir, _) = signed_in(joins).await;
        in_two_rooms(&active).await;
        let device = active.client.device_id().unwrap().to_owned();
        drop(active);
        account
            .inner
            .host
            .save(&super::clearing_key("slot"), "1")
            .await
            .unwrap();

        let (account, active) = restarted(account, &dir).await;
        // Shown as running a moment before the clear is written down as done.
        drop(account.inner.lifecycle.lock().await);

        let hall = RoomId::parse(HALL).unwrap();
        let waiting = RoomId::parse(WAITING).unwrap();
        let client = active.client.clone();
        assert_eq!(client.device_id(), Some(&*device), "another device");
        assert!(client.get_room(&hall).is_none(), "the hall was kept");
        assert!(client.get_room(&waiting).is_some(), "the waiting room went");
        assert_eq!(
            client
                .state_store()
                .load_send_queue_requests(&waiting)
                .await
                .unwrap()
                .len(),
            1
        );
        assert_eq!(cached(&client, &hall).await, (false, false));
        assert!(!marked(&account).await, "the clear is still marked");
        drop(client);
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A step that fails past the point of no return leaves the account
    /// failed as a clear to finish, never as a session that ended, with its
    /// session and queue kept; asking again finishes the clear and starts it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_failed_clear_says_so_keeps_the_session_and_finishes_when_asked_again() {
        for step in [&b"positions"[..], &b"check"[..]] {
            let (account, active, dir, _) = signed_in(joins).await;
            in_two_rooms(&active).await;
            let device = active.client.device_id().unwrap().to_owned();
            active
                .client
                .state_store()
                .set_custom_value(super::hooks::FAIL, step.to_vec())
                .await
                .unwrap();
            drop(active);

            account
                .inner
                .clear_cache()
                .await
                .expect_err("cleared with a failing step");
            assert!(matches!(*account.inner.phase.borrow(), Phase::Failed(_)));
            let summary = account.inner.summary.get();
            assert_eq!(summary.attention, Some(Attention::ClearUnfinished));
            assert!(marked(&account).await, "the clear is not marked");
            assert!(
                account
                    .inner
                    .host
                    .load("session/slot")
                    .await
                    .unwrap()
                    .is_some(),
                "the session went"
            );

            account
                .inner
                .clear_cache()
                .await
                .expect("cleared when asked again");
            let active = active_of(&account);
            let waiting = RoomId::parse(WAITING).unwrap();
            assert_eq!(active.client.device_id(), Some(&*device));
            assert!(
                active
                    .client
                    .get_room(&RoomId::parse(HALL).unwrap())
                    .is_none()
            );
            assert_eq!(
                active
                    .client
                    .state_store()
                    .load_send_queue_requests(&waiting)
                    .await
                    .unwrap()
                    .len(),
                1
            );
            assert_eq!(account.inner.summary.get().attention, None);
            assert!(!marked(&account).await);
            drop(active);
            account.shutdown().await;
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// Tokens a request refreshes while the clear stops the account are the
    /// ones stored and restored: the clear waits for the request, and reads
    /// the session once nothing else holds the client.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn tokens_refreshed_while_the_account_stops_are_kept() {
        let asked = Arc::new(AtomicU64::new(0));
        let counted = asked.clone();
        let (account, active, dir, _) = signed_in_asking(
            |received| match (received.method.as_str(), received.path.as_str()) {
                ("POST", "/_matrix/client/v3/login") => Some((
                    200,
                    json!({
                        "user_id": "@me:example.org",
                        "access_token": "token",
                        "refresh_token": "refresh",
                        "expires_in_ms": 3_600_000,
                        "device_id": "DEVICE",
                    }),
                )),
                ("POST", "/_matrix/client/v3/refresh") => Some((
                    200,
                    json!({
                        "access_token": "token2",
                        "refresh_token": "refresh2",
                        "expires_in_ms": 3_600_000,
                    }),
                )),
                _ => None,
            },
            move |received| {
                if received.path == "/_matrix/client/v3/account/3pid" {
                    if counted.fetch_add(1, Ordering::SeqCst) == 0 {
                        // Still under way when the clear starts.
                        std::thread::sleep(std::time::Duration::from_millis(200));
                        return Some((
                            401,
                            json!({ "errcode": "M_UNKNOWN_TOKEN", "error": "expired" }),
                        ));
                    }
                    return Some((200, json!({ "threepids": [] })));
                }
                None
            },
        )
        .await;
        let client = active.client.clone();
        drop(active);
        let request = tokio::spawn(async move {
            client
                .send(matrix_sdk::ruma::api::client::account::get_3pids::v3::Request::new())
                .await
                .map(|_| ())
        });
        while asked.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }

        // On a busy machine the sync may not stop in time: asked again then,
        // as the user would.
        while let Err(error) = account.inner.clear_cache().await {
            assert_eq!(error.code, ErrorCode::Timeout, "cleared: {error}");
        }

        request.await.unwrap().expect("the request went through");
        let stored = account
            .inner
            .host
            .load("session/slot")
            .await
            .unwrap()
            .unwrap();
        assert!(
            stored.contains("\"token2\""),
            "the old tokens were stored: {stored}"
        );
        assert!(
            stored.contains("\"refresh2\""),
            "the old tokens were stored: {stored}"
        );
        let active = active_of(&account);
        assert_eq!(
            active
                .client
                .session_tokens()
                .map(|tokens| tokens.access_token),
            Some("token2".to_owned())
        );
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A clear refused because the sync did not stop in time leaves the
    /// account as it was: the sync, which stops all the same, goes on, and
    /// the session stays.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_sync_goes_on_after_a_clear_it_did_not_stop_for() {
        use matrix_sdk_ui::sync_service::State;

        let (account, active, dir, _) = signed_in(|received| {
            received
                .path
                .ends_with("/org.matrix.simplified_msc3575/sync")
                .then(|| {
                    std::thread::sleep(std::time::Duration::from_millis(100));
                    (
                        200,
                        json!({ "pos": "1", "lists": {}, "rooms": {}, "extensions": {} }),
                    )
                })
        })
        .await;
        let patience = std::time::Duration::from_secs(60);
        let running = async |active: &crate::account::Active| {
            let mut states = active.sync.state();
            let wait = async {
                while !matches!(states.get(), State::Running) {
                    states.next().await.expect("the sync is there");
                }
            };
            tokio::time::timeout(patience, wait)
                .await
                .expect("the sync runs");
        };
        running(&active).await;
        active
            .client
            .state_store()
            .set_custom_value(super::hooks::FAIL, b"stop".to_vec())
            .await
            .unwrap();
        let before = account.inner.host.load("session/slot").await.unwrap();

        let refused = account.inner.clear_cache().await.unwrap_err();

        assert_eq!(refused.code, ErrorCode::Timeout);
        assert!(Arc::ptr_eq(&active, &active_of(&account)));
        running(&active).await;
        let after = account.inner.host.load("session/slot").await.unwrap();
        assert_eq!(before, after, "the session changed");
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A request queued by work that was under way when the clear started
    /// keeps its room: the clear reads the queue only once nothing else holds
    /// the client.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_request_queued_while_the_account_stops_keeps_its_room() {
        let (account, active, dir, _) = signed_in(joins).await;
        in_two_rooms(&active).await;
        let hall = RoomId::parse(HALL).unwrap();
        let client = active.client.clone();
        drop(active);
        // Work under way holds the client as the clear starts, and queues
        // its request once the account has stopped: before the clear can
        // read the queue, which waits for the client to be let go.
        let mut phase = account.inner.phase.subscribe();
        let late = tokio::spawn(async move {
            phase
                .wait_for(|phase| matches!(phase, Phase::Starting))
                .await
                .unwrap();
            queue_in(&client, &RoomId::parse(HALL).unwrap()).await;
        });

        account.inner.clear_cache().await.expect("cleared");
        late.await.unwrap();

        let active = active_of(&account);
        assert!(
            active.client.get_room(&hall).is_some(),
            "the hall went with its request"
        );
        assert_eq!(
            active
                .client
                .state_store()
                .load_send_queue_requests(&hall)
                .await
                .unwrap()
                .len(),
            1
        );
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
