//! What a login that a "Log in again" replaced on this device
//! (`auth::install_takeover`) had not sent yet, taken over by the login that
//! replaced it.
//!
//! The replaced login's stores are whole until the replacement starts. That
//! start takes over the send queue first, room by room, and only then are
//! those stores trimmed (`auth::settle_retired`):
//!
//! 1. [`take_in`], before the new client restores its session: the files
//!    still to upload, every request with its transaction ID and what depends
//!    on it, and what the old store knows of the room, its encryption above
//!    all, as a clear of the cache keeps a room with something waiting.
//! 2. [`Taken::settle`], before the queue may send: the first message in each
//!    room's queue is marked as failed, so that it goes only when the user
//!    sends it again, and holds back what was written after it, as any failed
//!    message does. It is the only one the replaced device can have sent
//!    without hearing of it. Reactions, deletions and votes show no message
//!    and go by themselves, ahead of it. Then the room leaves the old store,
//!    in one step.
//! 3. [`look_for_reactions`], once the account runs: a reaction that is on
//!    the homeserver already does not go again. Some homeservers would take
//!    it twice, and the others refuse the second as if it had failed. A
//!    second deletion or vote changes nothing.
//!
//! A room's rows in the old store are therefore the record that it is not
//! taken over yet. A start that stops anywhere before they go is followed by
//! one that does all of it again, and passes over what it finds here: nothing
//! was sent or deleted meanwhile, as the queue starts only afterwards. A room
//! that could not be taken over is taken out here again, and the old stores
//! stay whole for the next start ([`Left`]).

use std::collections::{BTreeMap, HashSet};
use std::{sync::Arc, time::Duration};

use matrix_sdk::{
    Client, Room,
    media::{MediaFormat, MediaRequestParameters, UniqueKey as _},
    room::{IncludeRelations, RelationsOptions},
    ruma::{
        EventId, OwnedEventId, OwnedRoomId, OwnedTransactionId, RoomId, UInt,
        events::{TimelineEventType, relation::RelationType, room::MediaSource},
    },
    sleep::sleep,
};
use matrix_sdk_base::{
    StateChanges,
    media::store::{DynMediaStore, IgnoreMediaRetentionPolicy, IntoMediaStore as _},
    store::{
        DependentQueuedRequest, DependentQueuedRequestKind, DynStateStore, IntoStateStore as _,
        QueueWedgeError, QueuedRequest, QueuedRequestKind, RoomLoadSettings, room_protection_key,
        room_required_key,
    },
};

use dirac_protocol::BackendError;
use serde_json::Value;

use super::{Active, send_queue};
use crate::{
    error::{Context, Result},
    host::{Host, Stores},
};

/// Why a message taken over is marked as failed.
const TAKEN_OVER: &str = "not sent before the account was signed in again";
/// What a reaction taken over waits for before it goes.
const LOOKED_FOR: &str = "not yet known whether it was sent before";

/// Whether a request waits for [`look_for_reactions`].
pub(super) fn is_looked_for(error: &QueueWedgeError) -> bool {
    matches!(error, QueueWedgeError::GenericApiError { msg } if msg == LOOKED_FOR)
}

/// The replaced logins whose stores stay whole, by the stores' name.
#[derive(Debug, Default)]
pub(super) struct Left {
    /// Something in them could not be taken over.
    unsent: HashSet<Option<String>>,
    /// They could not be read.
    unread: HashSet<Option<String>>,
}

impl Left {
    /// Whether the login's stores stay whole. Those with something in them
    /// do until it is taken over, however long that takes; those that cannot
    /// be read only until they are `given_up`, `auth::RETIRED_KEYS_KEPT`
    /// after a start first failed to.
    pub(super) fn holds(&self, stores: &Option<String>, given_up: bool) -> bool {
        self.unsent.contains(stores) || !given_up && self.unread.contains(stores)
    }

    /// Whether the login's stores could not be read.
    pub(super) fn is_unread(&self, stores: &Option<String>) -> bool {
        self.unread.contains(stores)
    }
}

/// One room's queue, as taken over from a replaced login.
struct TakenRoom {
    room_id: OwnedRoomId,
    /// Every request and what depends on it.
    rows: Vec<OwnedTransactionId>,
    files: Vec<MediaRequestParameters>,
}

/// A replaced login's stores with something not sent in them.
struct Source {
    stores: Option<String>,
    state: Arc<DynStateStore>,
    rooms: Vec<TakenRoom>,
}

/// Takes a room out of the old store, in one step. What was taken over is
/// only taken out again when that store surely has it all still: where it
/// does not say, the outer error ends the start, with both as they are.
async fn let_go(old: &DynStateStore, room_id: &RoomId) -> Result<Result<()>> {
    let clearing = "clearing the replaced login's send queue";
    let Err(error) = old.remove_room(room_id).await else {
        return Ok(Ok(()));
    };
    // It tidies its file afterwards, which can fail by itself.
    let left = old
        .load_rooms_with_unsent_requests()
        .await
        .context(clearing)?;
    Ok(if left.iter().any(|room| room == room_id) {
        Err(error).context(clearing)
    } else {
        Ok(())
    })
}

/// What was taken over and is still in the stores it came from.
#[derive(Default)]
pub(super) struct Taken {
    sources: Vec<Source>,
    left: Left,
}

fn store_error(what: &str, error: impl std::fmt::Display) -> BackendError {
    BackendError::internal(format!("{what}: {error}"))
}

/// Opens the state store of a replaced login, which nothing else opens: its
/// device's client is gone. None when it is gone: it is not made anew.
async fn open_state(
    host: &dyn Host,
    slot: &str,
    stores: Option<&str>,
) -> Result<Option<Arc<DynStateStore>>> {
    let named = Stores::named(stores);
    let opening = "opening the replaced login's rooms";
    if !host
        .holds_state_store(slot, named)
        .await
        .map_err(|error| store_error("looking for the replaced login's rooms", error))?
    {
        return Ok(None);
    }
    let location = host.store_location(slot, named);
    #[cfg(not(target_family = "wasm"))]
    let store =
        matrix_sdk::SqliteStateStore::open_with_config(&super::auth::store_config(host, &location))
            .await;
    #[cfg(target_family = "wasm")]
    let store = matrix_sdk_indexeddb::IndexeddbStateStore::builder()
        .name(location)
        .build()
        .await;
    store
        .map(|store| Some(store.into_state_store()))
        .map_err(|error| store_error(opening, error))
}

/// Opens the files of a replaced login.
async fn open_media(
    host: &dyn Host,
    slot: &str,
    stores: Option<&str>,
) -> Result<Arc<DynMediaStore>> {
    let location = host.store_location(slot, Stores::named(stores));
    #[cfg(not(target_family = "wasm"))]
    let store =
        matrix_sdk::SqliteMediaStore::open_with_config(&super::auth::store_config(host, &location))
            .await;
    #[cfg(target_family = "wasm")]
    let store = matrix_sdk_indexeddb::IndexeddbMediaStoreBuilder::with_prefix(&location)
        .build()
        .await;
    store
        .map(|store| store.into_media_store())
        .map_err(|error| store_error("opening the replaced login's files", error))
}

/// Takes over what the replaced logins `logins` of `slot`, named by their
/// stores with the oldest first, had not sent, into the stores of `client`,
/// which has not restored its session yet. An error leaves nothing to start
/// on: what could not be taken over could not be taken out again either.
pub(super) async fn take_in(
    host: &dyn Host,
    slot: &str,
    logins: Vec<Option<String>>,
    client: &Client,
) -> Result<Taken> {
    let mut taken = Taken::default();
    for stores in logins {
        let (state, rooms) = match unsent_in(host, slot, stores.as_deref()).await {
            Ok(None) => continue,
            Ok(Some((state, rooms))) => (state, rooms),
            Err(error) => {
                tracing::warn!(%error, "could not look for what a replaced login had not sent");
                taken.left.unread.insert(stores);
                continue;
            }
        };
        let mut source = Source {
            stores,
            state,
            rooms: Vec::new(),
        };
        for room_id in rooms {
            let mut room = TakenRoom {
                room_id,
                rows: Vec::new(),
                files: Vec::new(),
            };
            match take_room(host, slot, &source, client, &mut room).await {
                Ok(()) => source.rooms.push(room),
                Err(error) => {
                    #[cfg(test)]
                    if hooks::stopped(&error) {
                        return Err(error);
                    }
                    tracing::warn!(%error, "could not take over what was not sent in a room");
                    take_out(client, &room).await?;
                    taken.left.unsent.insert(source.stores.clone());
                }
            }
        }
        if !source.rooms.is_empty() {
            taken.sources.push(source);
        }
    }
    Ok(taken)
}

/// The state store of a replaced login and the rooms something waits in.
async fn unsent_in(
    host: &dyn Host,
    slot: &str,
    stores: Option<&str>,
) -> Result<Option<(Arc<DynStateStore>, Vec<OwnedRoomId>)>> {
    let Some(state) = open_state(host, slot, stores).await? else {
        return Ok(None);
    };
    let rooms = state
        .load_rooms_with_unsent_requests()
        .await
        .context("reading the replaced login's send queue")?;
    Ok((!rooms.is_empty()).then_some((state, rooms)))
}

/// Whether a request shows no message of its own: a reaction, a deletion, a
/// vote or the end of a poll.
fn shows_nothing(kind: &QueuedRequestKind) -> bool {
    match kind {
        QueuedRequestKind::Redaction { .. } => true,
        QueuedRequestKind::MediaUpload { .. } => false,
        QueuedRequestKind::Event { content, .. } => {
            send_queue::kind_without_message(content.raw().1).is_some()
        }
    }
}

/// What a reaction is to, and with what.
fn reaction(kind: &QueuedRequestKind) -> Option<(OwnedEventId, String)> {
    #[derive(serde::Deserialize)]
    struct Annotation {
        event_id: OwnedEventId,
        key: String,
    }
    let QueuedRequestKind::Event { content, .. } = kind else {
        return None;
    };
    let (content, event_type) = content.raw();
    (event_type == "m.reaction")
        .then(|| content.get_field::<Annotation>("m.relates_to").ok()?)
        .flatten()
        .map(|annotation| (annotation.event_id, annotation.key))
}

/// The files on this device that a room's queue refers to: those still to
/// upload, and those its messages show until they are sent.
fn files_of(
    requests: &[QueuedRequest],
    dependents: &[DependentQueuedRequest],
) -> Vec<MediaRequestParameters> {
    let mut files = BTreeMap::new();
    let mut add = |file: MediaRequestParameters| {
        files.insert(file.unique_key(), file);
    };
    for request in requests {
        if let QueuedRequestKind::MediaUpload { cache_key, .. } = &request.kind {
            add(cache_key.clone());
        }
    }
    for dependent in dependents {
        match &dependent.kind {
            DependentQueuedRequestKind::UploadFileOrThumbnail { cache_key, .. } => {
                add(cache_key.clone());
            }
            DependentQueuedRequestKind::FinishUpload { local_echo, .. } => {
                let Ok(content) = serde_json::to_value(local_echo) else {
                    continue;
                };
                for field in ["/url", "/info/thumbnail_url"] {
                    if let Some(uri) = content.pointer(field).and_then(|uri| uri.as_str()) {
                        add(MediaRequestParameters {
                            source: MediaSource::Plain(uri.into()),
                            format: MediaFormat::File,
                        });
                    }
                }
            }
            _ => {}
        }
    }
    files.into_values().collect()
}

/// What the replaced device kept beside a message because it may have sent it
/// already is done to the message: this device never sent it, and sends it as
/// another. An edit becomes what it says, and one the user deleted is gone.
fn with_edits(
    mut requests: Vec<QueuedRequest>,
    dependents: Vec<DependentQueuedRequest>,
) -> (Vec<QueuedRequest>, Vec<DependentQueuedRequest>) {
    let mut left = Vec::new();
    for dependent in dependents {
        let message = requests.iter().position(|request| {
            request.transaction_id == dependent.parent_transaction_id
                && dependent.parent_key.is_none()
                && matches!(request.kind, QueuedRequestKind::Event { .. })
        });
        match (message, dependent.kind) {
            (
                Some(message),
                DependentQueuedRequestKind::EditEvent {
                    new_content,
                    extra_content: new_extra,
                },
            ) => {
                // In the order they were made: the last one stays.
                if let QueuedRequestKind::Event {
                    content,
                    extra_content,
                    ..
                } = &mut requests[message].kind
                {
                    *content = new_content;
                    *extra_content = new_extra;
                }
            }
            (Some(message), DependentQueuedRequestKind::RedactEventWithReason { .. }) => {
                requests.remove(message);
            }
            (_, kind) => left.push(DependentQueuedRequest { kind, ..dependent }),
        }
    }
    (requests, left)
}

/// Copies one room's queue into the stores of `client`, and names in `room`
/// what it is about to write before it does.
async fn take_room(
    host: &dyn Host,
    slot: &str,
    source: &Source,
    client: &Client,
    room: &mut TakenRoom,
) -> Result<()> {
    let reading = "reading the replaced login's send queue";
    let writing = "taking over the replaced login's send queue";
    let (old, new) = (&source.state, client.state_store());
    let room_id = &*room.room_id;
    let requests = old
        .load_send_queue_requests(room_id)
        .await
        .context(reading)?;
    let dependents = old
        .load_dependent_queued_requests(room_id)
        .await
        .context(reading)?;
    let (requests, dependents) = with_edits(requests, dependents);

    room.files = files_of(&requests, &dependents);
    let mut missing = HashSet::new();
    if !room.files.is_empty() {
        let media = open_media(host, slot, source.stores.as_deref()).await?;
        for file in &room.files {
            let Some(content) = media
                .get_media_content(file)
                .await
                .map_err(|error| store_error("reading a file that was not sent", error))?
            else {
                missing.insert(file.unique_key());
                continue;
            };
            client
                .media_store()
                .lock()
                .await
                .map_err(|error| store_error("opening the media cache", error))?
                // Kept until it is uploaded, as the send queue keeps it.
                .add_media_content(file, content, IgnoreMediaRetentionPolicy::Yes)
                .await
                .map_err(|error| store_error("taking over a file that was not sent", error))?;
        }
    }
    #[cfg(test)]
    hooks::stop_at(host, "files").await?;

    take_room_info(old, new, room_id).await?;

    let here: HashSet<OwnedTransactionId> = new
        .load_send_queue_requests(room_id)
        .await
        .context(reading)?
        .into_iter()
        .map(|request| request.transaction_id)
        .chain(
            new.load_dependent_queued_requests(room_id)
                .await
                .context(reading)?
                .into_iter()
                .map(|dependent| (*dependent.own_transaction_id).to_owned()),
        )
        .collect();

    room.rows = requests
        .iter()
        .map(|request| request.transaction_id.clone())
        .chain(
            dependents
                .iter()
                .map(|dependent| (*dependent.own_transaction_id).to_owned()),
        )
        .collect();
    // What shows no message goes ahead of every message: none of them, marked
    // as failed, holds it back.
    let ahead = requests.iter().map(|request| request.priority).max();
    let (mut first, then): (Vec<_>, Vec<_>) = requests
        .into_iter()
        .partition(|request| shows_nothing(&request.kind));
    // Those that wait to be looked for hold back none of the others.
    first.sort_by_key(|request| reaction(&request.kind).is_some());
    let first = first.into_iter().map(|request| {
        let goes = send_queue::goes_by_itself(request.error.as_ref())
            && !send_queue::too_old(request.created_at);
        let error = if goes && reaction(&request.kind).is_some() {
            Some(QueueWedgeError::GenericApiError {
                msg: LOOKED_FOR.to_owned(),
            })
        } else {
            request.error
        };
        QueuedRequest {
            priority: ahead.unwrap_or(request.priority),
            error,
            ..request
        }
    });
    for request in first.chain(then) {
        let error = match (&request.kind, request.error) {
            (QueuedRequestKind::MediaUpload { cache_key, .. }, _)
                if missing.contains(&cache_key.unique_key()) =>
            {
                Some(QueueWedgeError::MissingMediaContent)
            }
            // This login's token is another.
            (_, Some(QueueWedgeError::ExpiredAccessToken)) => None,
            (_, error) => error,
        };
        if !here.contains(&request.transaction_id) {
            new.save_send_queue_request(
                room_id,
                request.transaction_id.clone(),
                request.created_at,
                request.kind,
                request.priority,
            )
            .await
            .context(writing)?;
        }
        if error.is_some() {
            new.update_send_queue_request_status(room_id, &request.transaction_id, error)
                .await
                .context(writing)?;
        }
        #[cfg(test)]
        hooks::stop_at(host, "request").await?;
    }
    for dependent in dependents {
        if !here.contains(&*dependent.own_transaction_id) {
            new.save_dependent_queued_request(
                room_id,
                &dependent.parent_transaction_id,
                dependent.own_transaction_id.clone(),
                dependent.created_at,
                dependent.kind,
            )
            .await
            .context(writing)?;
        }
        // What it waited for is done. All that waits for the same is.
        if let Some(key) = dependent.parent_key {
            new.mark_dependent_queued_requests_as_ready(
                room_id,
                &dependent.parent_transaction_id,
                key,
            )
            .await
            .context(writing)?;
        }
    }
    Ok(())
}

/// Takes over what the old store knows of the room, unless this one knows it:
/// that it must be encrypted, first of all. Its members are asked for anew.
async fn take_room_info(old: &DynStateStore, new: &DynStateStore, room_id: &RoomId) -> Result<()> {
    let reading = "reading the room of something not sent";
    let writing = "taking over the room of something not sent";
    for key in [room_protection_key(room_id), room_required_key(room_id)] {
        let Some(value) = old.get_custom_value(&key).await.context(reading)? else {
            continue;
        };
        if new.get_custom_value(&key).await.context(reading)?.is_none() {
            new.set_custom_value(&key, value).await.context(writing)?;
        }
    }
    let only = RoomLoadSettings::One(room_id.to_owned());
    if !new.get_room_infos(&only).await.context(reading)?.is_empty() {
        return Ok(());
    }
    let mut changes = StateChanges::default();
    for mut info in old.get_room_infos(&only).await.context(reading)? {
        info.mark_members_missing();
        changes.add_room(info);
    }
    new.save_changes(&changes).await.context(writing)
}

/// Takes out of the stores of `client` what was taken over of a room, whose
/// old stores stay.
async fn take_out(client: &Client, room: &TakenRoom) -> Result<()> {
    let undoing = "taking out what was taken over in part";
    let store = client.state_store();
    for row in &room.rows {
        store
            .remove_send_queue_request(&room.room_id, row)
            .await
            .context(undoing)?;
        store
            .remove_dependent_queued_request(&room.room_id, &row.to_string().into())
            .await
            .context(undoing)?;
    }
    for file in &room.files {
        client
            .media_store()
            .lock()
            .await
            .map_err(|error| store_error(undoing, error))?
            .remove_media_content(file)
            .await
            .map_err(|error| store_error(undoing, error))?;
    }
    Ok(())
}

impl Taken {
    /// Marks what was taken over as not sent, and takes it out of the stores
    /// it came from, once the session of `client` is restored and before its
    /// queue may send. Returns the logins whose stores must stay.
    pub(super) async fn settle(self, host: &dyn Host, client: &Client) -> Result<Left> {
        let Self { sources, mut left } = self;
        if !sources.is_empty() {
            // A queue opened while the whole queue is enabled starts to send.
            client.send_queue().set_enabled(false).await;
        }
        let mut rooms = 0;
        for source in sources {
            for room in source.rooms {
                let settled = async {
                    hold(client, &room).await?;
                    #[cfg(test)]
                    hooks::stop_at(host, "held").await?;
                    Ok(())
                }
                .await;
                let settled = match settled {
                    Ok(()) => let_go(&*source.state, &room.room_id).await?,
                    Err(error) => Err(error),
                };
                match settled {
                    Ok(()) => rooms += 1,
                    Err(error) => {
                        #[cfg(test)]
                        if hooks::stopped(&error) {
                            return Err(error);
                        }
                        tracing::warn!(%error, "could not settle what was not sent in a room");
                        take_out(client, &room).await?;
                        left.unsent.insert(source.stores.clone());
                    }
                }
            }
        }
        if rooms > 0 {
            tracing::info!(rooms, "took over what a replaced login had not sent");
        }
        #[cfg(test)]
        hooks::stop_at(host, "settled").await?;
        #[cfg(not(test))]
        let _ = host;
        Ok(left)
    }
}

/// Marks as failed the first message a room's queue would send of what was
/// taken over, unless it waits for the user already.
async fn hold(client: &Client, room: &TakenRoom) -> Result<()> {
    let marking = "marking what was not sent";
    let store = client.state_store();
    let ours = |request: &QueuedRequest| room.rows.contains(&request.transaction_id);
    let requests = store
        .load_send_queue_requests(&room.room_id)
        .await
        .context(marking)?;
    let head = requests
        .iter()
        .find(|request| ours(request) && !shows_nothing(&request.kind));
    if head.is_some_and(|head| {
        head.error.is_some() && !send_queue::goes_by_itself(head.error.as_ref())
    }) {
        return Ok(());
    }
    let marked: HashSet<_> = requests
        .iter()
        .filter(|request| send_queue::given_up(request.error.as_ref()))
        .map(|request| request.transaction_id.clone())
        .collect();
    let too_old = match (client.get_room(&room.room_id), head) {
        (Some(known), head) => {
            // The message the request is for: of a file, its event.
            let message = head.map(|head| match &head.kind {
                QueuedRequestKind::MediaUpload { related_to, .. } => related_to.clone(),
                _ => head.transaction_id.clone(),
            });
            let (echoes, _) = known
                .send_queue()
                .subscribe()
                .await
                .map_err(|error| store_error(marking, error))?;
            let echo = echoes.iter().find(|echo| {
                send_queue::shows_message(echo)
                    && match &message {
                        Some(message) => echo.transaction_id == *message,
                        // Its upload had just ended.
                        None => room.rows.contains(&echo.transaction_id),
                    }
            });
            match echo {
                Some(echo) => {
                    let handle = send_queue::send_handle(echo);
                    if !handle
                        .give_up()
                        .await
                        .map_err(|error| store_error(marking, error))?
                    {
                        return Err(BackendError::internal(
                            "a message that was not sent could not be marked",
                        ));
                    }
                    send_queue::too_old(handle.created_at)
                }
                None if head.is_none() => return Ok(()),
                None => false,
            }
        }
        (None, None) => return Ok(()),
        (None, Some(_)) => false,
    };
    if too_old {
        return Ok(());
    }
    // Not for its age: it is marked with the reason it has. A file's row may
    // be new.
    let now = store
        .load_send_queue_requests(&room.room_id)
        .await
        .context(marking)?;
    let given_up = now.iter().filter(|request| {
        send_queue::given_up(request.error.as_ref()) && !marked.contains(&request.transaction_id)
    });
    let mut rows: Vec<_> = given_up.map(|request| &request.transaction_id).collect();
    if rows.is_empty() {
        rows.extend(head.map(|head| &head.transaction_id));
    }
    for row in rows {
        let error = QueueWedgeError::GenericApiError {
            msg: TAKEN_OVER.to_owned(),
        };
        store
            .update_send_queue_request_status(&room.room_id, row, Some(error))
            .await
            .context(marking)?;
    }
    Ok(())
}

/// How long to wait at least, and at most, before the homeserver is asked
/// again about what it did not answer.
const ASK_AGAIN: [Duration; 2] = [Duration::from_secs(5), Duration::from_secs(300)];

/// Asks the homeserver about every reaction taken over, and lets go those it
/// does not have. Ends when none is left.
pub(super) async fn look_for_reactions(active: Arc<Active>) {
    let mut wait = ASK_AGAIN[0];
    loop {
        match look(&active).await {
            Ok(true) => return,
            Ok(false) => {}
            Err(error) => {
                tracing::warn!(%error, "could not look for the reactions taken over");
            }
        }
        sleep(wait).await;
        wait = (wait * 2).min(ASK_AGAIN[1]);
        // Not while there is no connection.
        active.client.next_sync_response().await;
    }
}

/// Looks for each reaction once. Says whether none is left to look for.
async fn look(active: &Active) -> Result<bool> {
    let reading = "reading the send queue";
    let store = active.client.state_store();
    let mut all = true;
    for room_id in store
        .load_rooms_with_unsent_requests()
        .await
        .context(reading)?
    {
        let requests = store
            .load_send_queue_requests(&room_id)
            .await
            .context(reading)?;
        for request in requests {
            if !request.error.as_ref().is_some_and(is_looked_for) {
                continue;
            }
            let (Some(room), Some((event_id, key))) =
                (active.client.get_room(&room_id), reaction(&request.kind))
            else {
                continue;
            };
            let sent = match is_there(&room, &event_id, &key).await {
                Ok(sent) => sent,
                // It has no such message, or does not say: it decides.
                Err(error) if answered(&error) => false,
                Err(error) => {
                    tracing::debug!(%error, "could not ask for a reaction");
                    all = false;
                    continue;
                }
            };
            let (echoes, _) = room
                .send_queue()
                .subscribe()
                .await
                .map_err(|error| store_error(reading, error))?;
            let Some(echo) =
                (echoes.iter()).find(|echo| echo.transaction_id == request.transaction_id)
            else {
                continue;
            };
            let handle = send_queue::send_handle(echo);
            let going = "letting a reaction go";
            if sent {
                let gone = handle.abort().await;
                gone.map_err(|error| store_error(going, error))?;
            } else {
                let goes = handle.unwedge().await;
                goes.map_err(|error| store_error(going, error))?;
            }
        }
    }
    Ok(all)
}

/// Whether the homeserver answered, other than that it is busy or takes no
/// such login.
fn answered(error: &matrix_sdk::Error) -> bool {
    error
        .as_client_api_error()
        .is_some_and(|answer| !matches!(answer.status_code.as_u16(), 401 | 429 | 502..=504))
}

/// Whether the user's reaction with `key` to an event is on the homeserver.
async fn is_there(room: &Room, event_id: &EventId, key: &str) -> matrix_sdk::Result<bool> {
    let mut from = None;
    loop {
        let options = RelationsOptions {
            from,
            limit: Some(UInt::from(100u32)),
            include_relations: IncludeRelations::RelationsOfTypeAndEventType(
                RelationType::Annotation,
                TimelineEventType::Reaction,
            ),
            ..Default::default()
        };
        let page = room.relations(event_id.to_owned(), options).await?;
        let found = page.chunk.iter().any(|event| {
            event.sender().as_deref() == Some(room.own_user_id())
                && event
                    .raw()
                    .get_field::<Value>("content")
                    .ok()
                    .flatten()
                    .is_some_and(|content| {
                        content.pointer("/m.relates_to/key").and_then(Value::as_str) == Some(key)
                    })
        });
        from = page.next_batch_token;
        if found || from.is_none() {
            return Ok(found);
        }
    }
}

/// Stops a take-over where a test asks, as the app's end would.
#[cfg(test)]
pub(super) mod hooks {
    use super::*;

    /// What a test saves under this names the step.
    pub const STOP: &str = "test/stop-taking-over";
    const STOPPED: &str = "stopped as the test asked";

    pub async fn stop_at(host: &dyn Host, step: &str) -> Result<()> {
        let asked = host.load(STOP).await.context("reading the step")?;
        if asked.as_deref() != Some(step) {
            return Ok(());
        }
        host.remove(STOP).await.context("forgetting the step")?;
        Err(BackendError::internal(STOPPED))
    }

    pub fn stopped(error: &BackendError) -> bool {
        error.message.ends_with(STOPPED)
    }
}

#[cfg(all(test, not(target_family = "wasm")))]
mod tests {
    use std::{
        path::{Path, PathBuf},
        sync::atomic::{AtomicUsize, Ordering},
    };

    use matrix_sdk::{
        ruma::{MilliSecondsSinceUnixEpoch, events::AnyMessageLikeEventContent, serde::Raw},
        send_queue::{LocalEcho, LocalEchoContent},
    };
    use matrix_sdk_base::store::{
        ChildTransactionId, FinishUploadThumbnailInfo, SerializableEventContent,
    };
    use serde_json::json;

    use super::*;
    use crate::{
        account::{
            AccountBackend, Phase,
            auth::{
                RETIRED_KEYS_KEPT,
                tests::{replace_login, replaced_days_ago, signed_in, start_on, unread_for_days},
            },
            fake,
        },
        host::native::DirHost,
    };

    const HALL: &str = "!hall:example.org";
    const YARD: &str = "!yard:example.org";

    /// Takes everything the account sends; an event gets the ID of its
    /// transaction.
    fn answer(received: &fake::Received) -> Option<(u16, Value)> {
        let path = received.path.as_str();
        let last = path.rsplit('/').next().unwrap_or_default();
        if received.method == "POST" && path.contains("/join") {
            let room = [HALL, YARD].into_iter().find(|room| {
                let name = room.trim_start_matches('!').split(':').next().unwrap();
                path.contains(name)
            });
            Some((200, json!({ "room_id": room? })))
        } else if path.contains("/state/m.room.encryption") {
            Some((404, json!({ "errcode": "M_NOT_FOUND", "error": "none" })))
        } else if received.method == "PUT" && (path.contains("/send/") || path.contains("/redact/"))
        {
            Some((200, json!({ "event_id": format!("${last}") })))
        } else if path.contains("/relations/") {
            Some((200, json!({ "chunk": [] })))
        } else if path.ends_with("/config") {
            Some((200, json!({ "m.upload.size": 1_000_000 })))
        } else if received.method == "POST" && path.contains("/upload") {
            static UPLOADED: AtomicUsize = AtomicUsize::new(0);
            let uri = format!(
                "mxc://example.org/uploaded{}",
                UPLOADED.fetch_add(1, Ordering::SeqCst)
            );
            Some((200, json!({ "content_uri": uri })))
        } else {
            None
        }
    }

    fn content(event_type: &str, content: Value) -> QueuedRequestKind {
        let raw = Raw::<AnyMessageLikeEventContent>::from_json(
            serde_json::value::to_raw_value(&content).unwrap(),
        );
        QueuedRequestKind::from(SerializableEventContent::from_raw(
            raw,
            event_type.to_owned(),
        ))
    }

    fn text(body: &str) -> QueuedRequestKind {
        content(
            "m.room.message",
            json!({ "msgtype": "m.text", "body": body }),
        )
    }

    fn local(name: &str) -> MediaRequestParameters {
        MediaRequestParameters {
            source: MediaSource::Plain(format!("mxc://send-queue.localhost/{name}").into()),
            format: MediaFormat::File,
        }
    }

    fn hours_ago(hours: u64) -> MilliSecondsSinceUnixEpoch {
        let now = u64::from(MilliSecondsSinceUnixEpoch::now().0);
        MilliSecondsSinceUnixEpoch(UInt::new_saturating(now - hours * 60 * 60 * 1000))
    }

    /// What an account wrote that its homeserver did not take: in the hall a
    /// text with an edit of it, a reply, one the user deleted again, a
    /// reaction and a deletion between them; in the yard a picture with its
    /// thumbnail, a vote, an edit of a message sent before, and a picture
    /// uploaded already with an edit of its caption.
    async fn write(active: &Active) {
        let store = active.client.state_store();
        let [hall, yard] = [HALL, YARD].map(|room| RoomId::parse(room).unwrap());
        for room in [&hall, &yard] {
            active.client.join_room_by_id(room).await.expect("joined");
        }
        let save = async |room: &RoomId, id: &str, kind: QueuedRequestKind, priority: usize| {
            store
                .save_send_queue_request(room, id.into(), hours_ago(1), kind, priority)
                .await
                .expect("queued");
        };
        let depends = async |room: &RoomId, on: &str, id: &str, kind| {
            store
                .save_dependent_queued_request(
                    room,
                    on.into(),
                    ChildTransactionId::from(id.to_owned()),
                    hours_ago(1),
                    kind,
                )
                .await
                .expect("queued");
        };
        let edit = |body: &str| {
            let QueuedRequestKind::Event { content, .. } = text(body) else {
                unreachable!()
            };
            DependentQueuedRequestKind::EditEvent {
                new_content: content,
                extra_content: None,
            }
        };

        save(&hall, "first", text("first"), 0).await;
        store
            .update_send_queue_request_status(
                &hall,
                "first".into(),
                Some(QueueWedgeError::ExpiredAccessToken),
            )
            .await
            .expect("marked");
        depends(&hall, "first", "first-edited", edit("first, edited")).await;
        let reaction = json!({ "m.relates_to": {
            "rel_type": "m.annotation", "event_id": "$theirs", "key": "👍",
        } });
        save(&hall, "reaction", content("m.reaction", reaction), 0).await;
        let reply = json!({
            "msgtype": "m.text", "body": "second",
            "m.relates_to": { "m.in_reply_to": { "event_id": "$theirs" } },
        });
        save(&hall, "second", content("m.room.message", reply), 0).await;
        save(&hall, "unwanted", text("unwanted"), 0).await;
        let gone = DependentQueuedRequestKind::RedactEventWithReason { reason: None };
        depends(&hall, "unwanted", "unwanted-gone", gone).await;
        let deletion = QueuedRequestKind::Redaction {
            redacts: OwnedEventId::try_from("$mine").unwrap(),
            reason: None,
        };
        save(&hall, "deletion", deletion, 0).await;

        for file in ["thumbnail", "picture"] {
            active
                .client
                .media_store()
                .lock()
                .await
                .unwrap()
                .add_media_content(
                    &local(file),
                    file.as_bytes().to_vec(),
                    IgnoreMediaRetentionPolicy::Yes,
                )
                .await
                .unwrap();
        }
        let upload = QueuedRequestKind::MediaUpload {
            content_type: "image/png".to_owned(),
            cache_key: local("thumbnail"),
            thumbnail_source: None,
            related_to: "event".into(),
        };
        save(&yard, "thumbnail", upload, 10).await;
        let picture = DependentQueuedRequestKind::UploadFileOrThumbnail {
            content_type: "image/png".to_owned(),
            cache_key: local("picture"),
            related_to: "event".into(),
            parent_is_thumbnail_upload: true,
        };
        depends(&yard, "thumbnail", "picture", picture).await;
        let echo = json!({
            "msgtype": "m.image", "body": "a picture", "filename": "picture.png",
            "url": "mxc://send-queue.localhost/picture",
            "info": { "thumbnail_url": "mxc://send-queue.localhost/thumbnail" },
        });
        let finish = DependentQueuedRequestKind::FinishUpload {
            local_echo: serde_json::from_value(echo).unwrap(),
            file_upload: "picture".into(),
            thumbnail_info: Some(FinishUploadThumbnailInfo {
                txn: "thumbnail".into(),
                width: None,
                height: None,
            }),
            extra_content: None,
        };
        depends(&yard, "picture", "event", finish).await;
        let vote = json!({
            "m.relates_to": { "rel_type": "m.reference", "event_id": "$poll" },
            "org.matrix.msc3381.poll.response": { "answers": ["1"] },
        });
        save(
            &yard,
            "vote",
            content("org.matrix.msc3381.poll.response", vote),
            0,
        )
        .await;
        let edit = json!({
            "msgtype": "m.text", "body": "* better",
            "m.new_content": { "msgtype": "m.text", "body": "better" },
            "m.relates_to": { "rel_type": "m.replace", "event_id": "$mine" },
        });
        save(&yard, "edit", content("m.room.message", edit), 0).await;
        let picture = |caption: &str| {
            let picture = json!({
                "msgtype": "m.image", "body": caption, "filename": "other.png",
                "url": "mxc://example.org/other",
            });
            content("m.room.message", picture)
        };
        save(&yard, "uploaded", picture("a caption"), 0).await;
        let QueuedRequestKind::Event { content, .. } = picture("a better caption") else {
            unreachable!()
        };
        let edit = DependentQueuedRequestKind::EditEvent {
            new_content: content,
            extra_content: None,
        };
        depends(&yard, "uploaded", "uploaded-edited", edit).await;
    }

    struct Replaced {
        host: Arc<DirHost>,
        dir: PathBuf,
        /// Where the stores of the login that was replaced are.
        old: PathBuf,
        log: fake::Log,
    }

    impl Replaced {
        /// An account that wrote this and closed, signed in again.
        async fn new() -> Self {
            Self::on(answer).await
        }

        async fn on(
            answer: impl Fn(&fake::Received) -> Option<(u16, Value)> + Send + Sync + 'static,
        ) -> Self {
            let (account, active, dir, log) = signed_in(answer).await;
            // Nothing of it goes out before the app closes.
            send_queue::hold_queue(&active).await;
            write(&active).await;
            drop(active);
            account.shutdown().await;
            drop(account);
            log.lock().unwrap().clear();
            let host = Arc::new(DirHost::new(&dir, "Dirac test"));
            let old = replace_login(host.as_ref()).await;
            Self {
                host,
                dir,
                old,
                log,
            }
        }

        async fn start(&self) -> (AccountBackend, Phase) {
            start_on(self.host.clone()).await
        }

        async fn started(&self) -> (AccountBackend, Arc<Active>) {
            let (account, phase) = self.start().await;
            let Phase::Active(active) = phase else {
                panic!("the account did not start");
            };
            (account, active)
        }

        /// The transactions sent, in order.
        fn sent(&self) -> Vec<String> {
            let log = self.log.lock().unwrap();
            log.iter()
                .filter(|line| {
                    line.starts_with("PUT")
                        && (line.contains("/send/") || line.contains("/redact/"))
                })
                .map(|line| {
                    let path = line.split(['?', ' ']).nth(1).unwrap_or_default();
                    path.rsplit('/').next().unwrap().to_owned()
                })
                .collect()
        }

        async fn wait_sent(&self, count: usize) -> Vec<String> {
            for _ in 0..400 {
                if self.sent().len() >= count {
                    break;
                }
                matrix_sdk::sleep::sleep(std::time::Duration::from_millis(25)).await;
            }
            // Nothing follows.
            matrix_sdk::sleep::sleep(std::time::Duration::from_millis(500)).await;
            self.sent()
        }

        fn trimmed(&self) -> bool {
            self.old.join("matrix-sdk-crypto.sqlite3").exists()
                && !self.old.join("matrix-sdk-state.sqlite3").exists()
                && !self.old.join("matrix-sdk-media.sqlite3").exists()
        }

        fn whole(&self) -> bool {
            self.old.join("matrix-sdk-state.sqlite3").exists()
                && self.old.join("matrix-sdk-media.sqlite3").exists()
        }
    }

    async fn echoes(active: &Active, room: &str) -> Vec<LocalEcho> {
        let room = active
            .client
            .get_room(&RoomId::parse(room).unwrap())
            .expect("the room is known");
        room.send_queue().subscribe().await.expect("read").0
    }

    /// What is shown of a room's queue: each message, and whether it failed
    /// and why.
    fn shown(echoes: &[LocalEcho]) -> Vec<(String, Option<String>)> {
        echoes
            .iter()
            .filter(|echo| send_queue::shows_message(echo))
            .filter_map(|echo| match &echo.content {
                LocalEchoContent::Event { send_error, .. } => Some((
                    echo.transaction_id.to_string(),
                    send_error.as_ref().map(ToString::to_string),
                )),
                _ => None,
            })
            .collect()
    }

    fn failed() -> Option<String> {
        let error = QueueWedgeError::GenericApiError {
            msg: TAKEN_OVER.to_owned(),
        };
        Some(error.to_string())
    }

    async fn retry(active: &Active, room: &str) {
        let echoes = echoes(active, room).await;
        send_queue::send_handle(&echoes[0])
            .unwedge()
            .await
            .expect("tried again");
    }

    /// Everything is there once, in the order written; what shows no message
    /// went, and a message goes only when it is sent again.
    async fn all_is_there(replaced: &Replaced, active: &Active) {
        let mut ahead = replaced.wait_sent(3).await;
        ahead.sort();
        assert_eq!(ahead, ["deletion", "reaction", "vote"], "by themselves");
        assert_eq!(
            shown(&echoes(active, HALL).await),
            [("first".to_owned(), failed()), ("second".to_owned(), None)]
        );
        assert_eq!(
            shown(&echoes(active, YARD).await),
            [
                ("edit".to_owned(), None),
                ("uploaded".to_owned(), None),
                ("event".to_owned(), failed())
            ]
        );
        assert_eq!(
            active.timelines.sent_content("first").expect("kept")["body"],
            "first, edited"
        );
        let uploaded = active.timelines.sent_content("uploaded").expect("kept");
        assert_eq!(uploaded["body"], "a better caption");
        assert_eq!(uploaded["url"], "mxc://example.org/other");
        for file in ["thumbnail", "picture"] {
            let media = active.client.media_store().lock().await.unwrap();
            let kept = media.get_media_content(&local(file)).await.unwrap();
            assert_eq!(kept.as_deref(), Some(file.as_bytes()), "{file}");
        }
        assert!(replaced.trimmed(), "{:?}", list(&replaced.old));

        retry(active, HALL).await;
        let sent = replaced.wait_sent(5).await;
        assert_eq!(sent[3..], ["first", "second"], "{sent:?}");
        // The picture's row is the one that failed.
        let yard = echoes(active, YARD).await;
        let picture = yard
            .iter()
            .find(|echo| *echo.transaction_id == *"event")
            .unwrap();
        send_queue::send_handle(picture)
            .unwedge()
            .await
            .expect("tried again");
        let sent = replaced.wait_sent(8).await;
        assert_eq!(
            sent[5..],
            ["event", "edit", "uploaded"],
            "{:?}",
            replaced.log.lock().unwrap()
        );
        let store = active.client.state_store();
        assert!(
            store
                .load_rooms_with_unsent_requests()
                .await
                .unwrap()
                .is_empty()
        );
    }

    fn days_kept() -> u64 {
        RETIRED_KEYS_KEPT.as_secs() / (24 * 60 * 60)
    }

    fn list(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .map(|entries| {
                entries
                    .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default()
    }

    /// What was not sent when a login ended is there once the same user
    /// signed in again: it stands as failed until it is sent again, in the
    /// order written, with its files and edits, and what shows no message
    /// goes by itself.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn what_was_not_sent_is_there_after_signing_in_again() {
        let replaced = Replaced::new().await;
        let (account, active) = replaced.started().await;
        all_is_there(&replaced, &active).await;
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&replaced.dir);
    }

    /// An app that ends at any step of it loses nothing and brings nothing
    /// twice.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stopped_at_any_step_nothing_is_lost_or_there_twice() {
        for step in ["files", "request", "held", "settled"] {
            let replaced = Replaced::new().await;
            replaced.host.save(hooks::STOP, step).await.unwrap();
            let (account, phase) = replaced.start().await;
            assert!(!matches!(phase, Phase::Active(_)), "{step}: not stopped");
            drop(phase);
            assert!(replaced.whole(), "{step}: {:?}", list(&replaced.old));
            assert_eq!(replaced.sent(), Vec::<String>::new(), "{step}");
            account.shutdown().await;
            drop(account);

            let (account, active) = replaced.started().await;
            all_is_there(&replaced, &active).await;
            drop(active);
            account.shutdown().await;
            let _ = std::fs::remove_dir_all(&replaced.dir);
        }
    }

    /// Where the files of one room cannot be read, that room stays where it
    /// is, whole, and nothing of it is half here; the other is taken over.
    /// The next start that can read them takes them over.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_room_that_cannot_be_taken_over_stays_whole() {
        let replaced = Replaced::new().await;
        let files = replaced.old.join("matrix-sdk-media.sqlite3");
        let aside = replaced.dir.join("aside");
        std::fs::rename(&files, &aside).unwrap();
        std::fs::create_dir(&files).unwrap();

        let (account, active) = replaced.started().await;
        assert_eq!(shown(&echoes(&active, HALL).await).len(), 2);
        let yard = RoomId::parse(YARD).unwrap();
        let store = active.client.state_store();
        assert!(
            store
                .load_send_queue_requests(&yard)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            store
                .load_dependent_queued_requests(&yard)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(replaced.whole(), "{:?}", list(&replaced.old));
        drop(active);
        account.shutdown().await;
        drop(account);

        // However long that takes.
        replaced_days_ago(replaced.host.as_ref(), 2 * days_kept()).await;
        let (account, active) = replaced.started().await;
        assert!(replaced.whole(), "{:?}", list(&replaced.old));
        drop(active);
        account.shutdown().await;
        drop(account);

        // The keys' time is not up, so that they stay once the rest went.
        replaced_days_ago(replaced.host.as_ref(), 1).await;
        std::fs::remove_dir(&files).unwrap();
        std::fs::rename(&aside, &files).unwrap();
        let (account, active) = replaced.started().await;
        all_is_there(&replaced, &active).await;
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&replaced.dir);
    }

    /// Stores that cannot be read at all are looked at by every start, and go
    /// 30 days after the first that could not read them: not because the app
    /// was closed that long.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stores_that_cannot_be_read_stay_for_a_while() {
        let replaced = Replaced::new().await;
        let state = replaced.old.join("matrix-sdk-state.sqlite3");
        for entry in list(&replaced.old) {
            if entry.starts_with("matrix-sdk-state.sqlite3-") {
                std::fs::remove_file(replaced.old.join(entry)).unwrap();
            }
        }
        std::fs::write(&state, "nothing that can be read").unwrap();
        let stays = async || {
            let (account, active) = replaced.started().await;
            assert!(replaced.whole(), "{:?}", list(&replaced.old));
            drop(active);
            account.shutdown().await;
        };
        replaced_days_ago(replaced.host.as_ref(), days_kept() + 1).await;
        stays().await;
        unread_for_days(replaced.host.as_ref(), days_kept() - 1).await;
        stays().await;
        unread_for_days(replaced.host.as_ref(), days_kept() + 1).await;
        let (account, active) = replaced.started().await;
        assert!(!state.exists(), "{:?}", list(&replaced.old));
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&replaced.dir);
    }

    /// A reaction the homeserver had taken before the login ended does not go
    /// again, and nobody is told that it was not sent.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_reaction_that_was_sent_does_not_go_again() {
        let replaced = Replaced::on(|received| {
            if received.path.contains("/relations/") {
                let there = json!({
                    "type": "m.reaction", "event_id": "$there", "sender": "@me:example.org",
                    "origin_server_ts": 1, "room_id": HALL,
                    "content": { "m.relates_to": {
                        "rel_type": "m.annotation", "event_id": "$theirs", "key": "👍",
                    } },
                });
                return Some((200, json!({ "chunk": [there] })));
            }
            answer(received)
        })
        .await;
        let (account, active) = replaced.started().await;
        let mut ahead = replaced.wait_sent(3).await;
        ahead.sort();
        assert_eq!(ahead, ["deletion", "vote"]);
        assert_eq!(shown(&echoes(&active, HALL).await).len(), 2);
        assert_eq!(active.dropped.get().len(), 0, "told that it was not sent");
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&replaced.dir);
    }
}
