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
//!    Every message is marked as failed as it is written here: it goes only
//!    when the user sends it again. The first of a room shows that, and the
//!    others wait for it (`send_queue::RoomQueue`): sent again, it takes them
//!    along, and deleted, it leaves the next to the user. Reactions, deletions
//!    and votes show no message and go by themselves, ahead of them.
//! 2. [`Taken::settle`], before the queue may send: a file that was uploaded
//!    already is marked as well. Then the room leaves the old store, in one
//!    step.
//! 3. [`look_for_reactions`], once the account runs: a reaction that is on
//!    the homeserver already does not go again. Some homeservers would take
//!    it twice, and the others refuse the second as if it had failed. A
//!    second deletion or vote changes nothing.
//!
//! How far each room came is noted with the replaced login ([`Taking`]): what
//! is to be copied before anything is, and when the room is held here. The
//! account only ever runs with rooms that are held or not here at all. So a
//! start that stops anywhere is followed by one that does it again, and by
//! one that cannot read the old stores any more: that one takes out what is
//! here in part, which the old stores have whole, and holds what is here
//! whole. From then on the user sends and deletes it here, and a later start
//! that can read the old stores takes none of it from them again. A room that
//! could not be copied is taken out here as well, and the old stores stay
//! whole for the next start ([`Left`]).

use std::collections::{BTreeMap, HashSet};
use std::{sync::Arc, time::Duration};

use matrix_sdk::{
    Client, Room,
    media::{MediaFormat, MediaRequestParameters, UniqueKey as _},
    room::{IncludeRelations, RelationsOptions},
    ruma::{
        EventId, OwnedEventId, OwnedRoomId, OwnedTransactionId, RoomId, UInt,
        events::{TimelineEventType, relation::RelationType, room::MediaSource},
        serde::Raw,
    },
    sleep::sleep,
};
use matrix_sdk_base::{
    StateChanges,
    media::store::{DynMediaStore, IgnoreMediaRetentionPolicy, IntoMediaStore as _},
    store::{
        DependentQueuedRequest, DependentQueuedRequestKind, DynStateStore, IntoStateStore as _,
        QueueWedgeError, QueuedRequest, QueuedRequestKind, RoomLoadSettings, SentRequestKey,
        SerializableEventContent, room_protection_key, room_required_key,
    },
};

use dirac_protocol::BackendError;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{Active, auth::save_taking, send_queue, timeline::replacement_of};
use crate::{
    error::{Context, Result},
    host::{Host, Stores},
};

/// Why a message taken over is marked as failed.
const TAKEN_OVER: &str = "not sent before the account was signed in again";
/// The priority the send queue gives what waited for an upload, once that is
/// done: ahead of what was written meanwhile.
const READY: usize = 10;
/// What a reaction taken over waits for before it goes.
const LOOKED_FOR: &str = "not yet known whether it was sent before";

pub(super) fn taken_over() -> QueueWedgeError {
    QueueWedgeError::GenericApiError {
        msg: TAKEN_OVER.to_owned(),
    }
}

/// Whether a message waits for the user because it was taken over.
pub(super) fn is_taken_over(error: &QueueWedgeError) -> bool {
    matches!(error, QueueWedgeError::GenericApiError { msg } if msg == TAKEN_OVER)
}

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

/// How far the take-over of a room came.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Progress {
    /// Some of it may be here. Nothing was sent or deleted.
    Copying,
    /// All of it is here. Nothing was sent or deleted.
    Whole,
    /// It is the user's here, and no longer the old stores'.
    Held,
}

/// One room's queue on its way from a replaced login, noted with that login.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Taking {
    /// Every request and what depends on it.
    rows: Vec<OwnedTransactionId>,
    /// The files copied with them, as the media store names them in JSON.
    files: Vec<String>,
    progress: Progress,
}

/// The rooms of a replaced login whose take-over began and is not over.
pub(crate) type Takings = BTreeMap<OwnedRoomId, Taking>;

/// One room's queue, as taken over from a replaced login.
struct TakenRoom {
    room_id: OwnedRoomId,
    taking: Taking,
}

/// A replaced login with something not sent.
struct Source {
    stores: Option<String>,
    /// None where it cannot be read now.
    state: Option<Arc<DynStateStore>>,
    rooms: Vec<TakenRoom>,
}

/// Where the take-over of a slot's replaced logins is noted.
#[derive(Clone, Copy)]
struct Notes<'a> {
    host: &'a dyn Host,
    /// The slot, and whose it is.
    slot: (&'a str, &'a str),
}

impl Notes<'_> {
    async fn note(&self, stores: &Option<String>, room: &TakenRoom) -> Result<()> {
        let taking = Some(room.taking.clone());
        save_taking(self.host, self.slot, stores, &room.room_id, taking).await
    }

    async fn forget(&self, stores: &Option<String>, room_id: &RoomId) -> Result<()> {
        save_taking(self.host, self.slot, stores, room_id, None).await
    }
}

/// What was taken over and is not held yet, or still in the stores it came
/// from.
pub(super) struct Taken<'a> {
    notes: Notes<'a>,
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

/// Takes over what the replaced logins `logins` of a slot and its user, named
/// by their stores with the oldest first, had not sent, into the stores of `client`,
/// which has not restored its session yet. An error leaves nothing to start
/// on: what could not be taken over could not be taken out again either.
pub(super) async fn take_in<'a>(
    host: &'a dyn Host,
    slot: (&'a str, &'a str),
    logins: Vec<(Option<String>, Takings)>,
    client: &Client,
) -> Result<Taken<'a>> {
    let notes = Notes { host, slot };
    let mut taken = Taken {
        notes,
        sources: Vec::new(),
        left: Left::default(),
    };
    // What a login replaced since has in part, of one that has it whole.
    let mut in_part: HashSet<OwnedTransactionId> = HashSet::new();
    for (stores, mut takings) in logins {
        let (state, rooms) = match unsent_in(host, slot.0, stores.as_deref()).await {
            Ok(Some((state, rooms))) => (Some(state), rooms),
            Ok(None) => (None, Vec::new()),
            Err(error) => {
                tracing::warn!(%error, "could not look for what a replaced login had not sent");
                taken.left.unread.insert(stores.clone());
                let mut rooms = Vec::new();
                for (room_id, taking) in takings {
                    let room = TakenRoom { room_id, taking };
                    if room.taking.progress == Progress::Copying {
                        take_out(client, &room).await?;
                        notes.forget(&stores, &room.room_id).await?;
                        in_part.extend(room.taking.rows);
                    } else {
                        rooms.push(room);
                    }
                }
                taken.sources.push(Source {
                    stores,
                    state: None,
                    rooms,
                });
                continue;
            }
        };
        let mut source = Source {
            stores,
            state,
            rooms: Vec::new(),
        };
        for room_id in rooms {
            let taking = takings.remove(&room_id).unwrap_or(Taking {
                rows: Vec::new(),
                files: Vec::new(),
                progress: Progress::Copying,
            });
            let mut room = TakenRoom { room_id, taking };
            let done = match room.taking.progress {
                Progress::Copying => false,
                // Not copied again: the old files may be out of reach by now.
                Progress::Whole => is_here(client, &room).await?,
                Progress::Held => true,
            };
            if done {
                source.rooms.push(room);
                continue;
            }
            match take_room(notes, &source, client, &in_part, &mut room).await {
                Ok(()) => source.rooms.push(room),
                Err(error) => {
                    #[cfg(test)]
                    if hooks::stopped(&error) {
                        return Err(error);
                    }
                    tracing::warn!(%error, "could not take over what was not sent in a room");
                    take_out(client, &room).await?;
                    notes.forget(&source.stores, &room.room_id).await?;
                    taken.left.unsent.insert(source.stores.clone());
                }
            }
        }
        // Those had left the old store already.
        for room_id in takings.keys() {
            notes.forget(&source.stores, room_id).await?;
        }
        taken.sources.push(source);
    }
    Ok(taken)
}

/// Whether every request noted is in the stores of `client`: they may have
/// been copied to those of a login replaced since.
async fn is_here(client: &Client, room: &TakenRoom) -> Result<bool> {
    let reading = "reading what was taken over";
    let store = client.state_store();
    let requests = store
        .load_send_queue_requests(&room.room_id)
        .await
        .context(reading)?;
    let dependents = store
        .load_dependent_queued_requests(&room.room_id)
        .await
        .context(reading)?;
    Ok(room.taking.rows.iter().all(|row| {
        requests
            .iter()
            .any(|request| request.transaction_id == *row)
            || dependents
                .iter()
                .any(|dependent| *dependent.own_transaction_id == **row)
    }))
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

/// Whether a message, a file or an edit is still to be sent, of the rooms the
/// send queue has something for.
pub(super) async fn any(client: &Client) -> Result<bool> {
    let reading = "reading the send queue";
    let store = client.state_store();
    for room_id in store
        .load_rooms_with_unsent_requests()
        .await
        .context(reading)?
    {
        let requests = store
            .load_send_queue_requests(&room_id)
            .await
            .context(reading)?;
        if requests.iter().any(|request| !shows_nothing(&request.kind)) {
            return Ok(true);
        }
        // What waits for a request that is done: an edit of a message just
        // sent, or a message whose file is uploaded.
        let dependents = store
            .load_dependent_queued_requests(&room_id)
            .await
            .context(reading)?;
        if dependents.iter().any(|dependent| {
            !matches!(
                dependent.kind,
                DependentQueuedRequestKind::RedactEventWithReason { .. }
                    | DependentQueuedRequestKind::ReactEvent { .. }
            )
        }) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Whether a request shows no message of its own: a reaction, a deletion, a
/// vote or the end of a poll.
pub(super) fn shows_nothing(kind: &QueuedRequestKind) -> bool {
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

/// The edits of messages sent already that were about to be queued, as the
/// requests they are, each where it was written: queued by the SDK, they
/// would go ahead of everything. Nothing else of `dependents` changes.
fn with_edits_of_sent(
    requests: &mut Vec<QueuedRequest>,
    dependents: Vec<DependentQueuedRequest>,
) -> Result<Vec<DependentQueuedRequest>> {
    let mut left = Vec::new();
    for dependent in dependents {
        let event_id = (dependent.parent_key.clone()).and_then(SentRequestKey::into_event_id);
        let (
            DependentQueuedRequestKind::EditEvent {
                new_content,
                extra_content,
            },
            Some(event_id),
        ) = (&dependent.kind, event_id)
        else {
            left.push(dependent);
            continue;
        };
        let (content, event_type) = new_content.raw();
        let reading = "reading an edit that was not sent";
        let mut content: Value = content.deserialize_as().context(reading)?;
        if let Some(fields) = content.as_object_mut() {
            fields.remove("m.relates_to");
            for (key, value) in extra_content.iter().flatten() {
                if key != "m.relates_to" && key != "m.new_content" {
                    fields.entry(key).or_insert_with(|| value.clone());
                }
            }
        }
        let edit = replacement_of(
            &content,
            event_id.as_str(),
            Some(Value::Object(Default::default())),
        )?;
        let edit = serde_json::value::to_raw_value(&edit).context(reading)?;
        let at = requests
            .iter()
            .position(|request| request.created_at > dependent.created_at)
            .unwrap_or(requests.len());
        requests.insert(
            at,
            QueuedRequest {
                kind: SerializableEventContent::from_raw(
                    Raw::from_json(edit),
                    event_type.to_owned(),
                )
                .into(),
                transaction_id: dependent.own_transaction_id.into(),
                error: None,
                priority: 0,
                created_at: dependent.created_at,
            },
        );
    }
    Ok(left)
}

/// Copies one room's queue into the stores of `client`, without what is
/// `in_part` elsewhere. What it is about to write is in `room`, and noted,
/// before it does.
async fn take_room(
    notes: Notes<'_>,
    source: &Source,
    client: &Client,
    in_part: &HashSet<OwnedTransactionId>,
    room: &mut TakenRoom,
) -> Result<()> {
    let (host, slot) = (notes.host, notes.slot.0);
    let reading = "reading the replaced login's send queue";
    let writing = "taking over the replaced login's send queue";
    let new = client.state_store();
    let Some(old) = &source.state else {
        return Err(BackendError::internal("the replaced login is not open"));
    };
    let room_id = &*room.room_id.clone();
    let mut requests = old
        .load_send_queue_requests(room_id)
        .await
        .context(reading)?;
    let mut dependents = old
        .load_dependent_queued_requests(room_id)
        .await
        .context(reading)?;
    requests.retain(|request| !in_part.contains(&request.transaction_id));
    dependents.retain(|dependent| !in_part.contains(&*dependent.own_transaction_id));
    let (mut requests, dependents) = with_edits(requests, dependents);
    let dependents = with_edits_of_sent(&mut requests, dependents)?;

    let files = files_of(&requests, &dependents);
    room.taking = Taking {
        rows: requests
            .iter()
            .map(|request| request.transaction_id.clone())
            .chain(
                dependents
                    .iter()
                    .map(|dependent| (*dependent.own_transaction_id).to_owned()),
            )
            .collect(),
        files: files
            .iter()
            .map(serde_json::to_string)
            .collect::<std::result::Result<_, _>>()
            .context("naming a file that was not sent")?,
        progress: Progress::Copying,
    };
    notes.note(&source.stores, room).await?;
    #[cfg(test)]
    hooks::stop_at(host, "noted").await?;
    let mut missing = HashSet::new();
    if !files.is_empty() {
        let media = open_media(host, slot, source.stores.as_deref()).await?;
        for file in &files {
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

    // What shows no message goes ahead of every message: none of them, marked
    // as failed, holds it back.
    let ahead = requests.iter().map(|request| request.priority).max();
    let ahead = ahead.map_or(READY, |most| most.max(READY));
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
            priority: ahead,
            error,
            ..request
        }
    });
    // Every message waits for the user.
    let then = then.into_iter().map(|request| {
        let error = match request.error {
            error if !send_queue::goes_by_itself(error.as_ref()) => error,
            _ if send_queue::too_old(request.created_at) => Some(send_queue::give_up()),
            _ => Some(taken_over()),
        };
        QueuedRequest { error, ..request }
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
    room.taking.progress = Progress::Whole;
    notes.note(&source.stores, room).await?;
    #[cfg(test)]
    hooks::stop_at(host, "whole").await?;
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
    for row in &room.taking.rows {
        store
            .remove_send_queue_request(&room.room_id, row)
            .await
            .context(undoing)?;
        store
            .remove_dependent_queued_request(&room.room_id, &row.to_string().into())
            .await
            .context(undoing)?;
    }
    for file in &room.taking.files {
        let file = serde_json::from_str::<MediaRequestParameters>(file).context(undoing)?;
        client
            .media_store()
            .lock()
            .await
            .map_err(|error| store_error(undoing, error))?
            .remove_media_content(&file)
            .await
            .map_err(|error| store_error(undoing, error))?;
    }
    Ok(())
}

impl Taken<'_> {
    /// Marks what was taken over as not sent, and takes it out of the stores
    /// it came from, once the session of `client` is restored and before its
    /// queue may send. Returns the logins whose stores must stay.
    pub(super) async fn settle(self, client: &Client) -> Result<Left> {
        let Self {
            notes,
            sources,
            mut left,
        } = self;
        if sources.iter().any(|source| !source.rooms.is_empty()) {
            // A queue opened while the whole queue is enabled starts to send.
            client.send_queue().set_enabled(false).await;
        }
        let mut rooms = 0;
        for Source {
            stores,
            state,
            rooms: taken,
        } in sources
        {
            for mut room in taken {
                if room.taking.progress != Progress::Held {
                    if let Err(error) = hold(client, &room).await {
                        tracing::warn!(%error, "could not hold what was not sent in a room");
                        take_out(client, &room).await?;
                        notes.forget(&stores, &room.room_id).await?;
                        left.unsent.insert(stores.clone());
                        continue;
                    }
                    room.taking.progress = Progress::Held;
                    notes.note(&stores, &room).await?;
                    rooms += 1;
                }
                #[cfg(test)]
                hooks::stop_at(notes.host, "held").await?;
                let Some(old) = &state else {
                    continue;
                };
                if let Err(error) = old.remove_room(&room.room_id).await {
                    // The next start does it, or finds it done.
                    tracing::warn!(%error, "could not clear a replaced login's send queue");
                    left.unsent.insert(stores.clone());
                    continue;
                }
                notes.forget(&stores, &room.room_id).await?;
            }
        }
        if rooms > 0 {
            tracing::info!(rooms, "took over what a replaced login had not sent");
        }
        #[cfg(test)]
        hooks::stop_at(notes.host, "settled").await?;
        Ok(left)
    }
}

/// Marks a file taken over whose turn it is as failed, like every message:
/// its event, or the upload after its thumbnail's, has no request yet, and
/// would go ahead of everything once the queue starts.
async fn hold(client: &Client, room: &TakenRoom) -> Result<()> {
    let marking = "marking a file that was not sent";
    let store = client.state_store();
    let rows = &room.taking.rows;
    let ready: Vec<_> = store
        .load_dependent_queued_requests(&room.room_id)
        .await
        .context(marking)?
        .into_iter()
        .filter(|dependent| {
            dependent.parent_key.is_some()
                && rows
                    .iter()
                    .any(|row| **row == *dependent.own_transaction_id)
        })
        .filter_map(|dependent| match dependent.kind {
            DependentQueuedRequestKind::FinishUpload { .. } => {
                Some(dependent.own_transaction_id.into())
            }
            DependentQueuedRequestKind::UploadFileOrThumbnail { related_to, .. } => {
                Some(related_to)
            }
            _ => None,
        })
        .collect();
    if ready.is_empty() {
        return Ok(());
    }
    let failed = || BackendError::internal("a file that was not sent could not be marked");
    let known = client.get_room(&room.room_id).ok_or_else(failed)?;
    for message in ready {
        let message: OwnedTransactionId = message;
        let (echoes, _) = known
            .send_queue()
            .subscribe()
            .await
            .map_err(|error| store_error(marking, error))?;
        let echo = (echoes.iter())
            .find(|echo| echo.transaction_id == message)
            .ok_or_else(failed)?;
        let handle = send_queue::send_handle(echo);
        let marked = handle.give_up().await;
        if !marked.map_err(|error| store_error(marking, error))? {
            return Err(failed());
        }
        if send_queue::too_old(handle.created_at) {
            continue;
        }
        // Not for its age: it is marked with the reason it has.
        let requests = store
            .load_send_queue_requests(&room.room_id)
            .await
            .context(marking)?;
        for request in requests {
            let of_it = request.transaction_id == message
                || matches!(&request.kind, QueuedRequestKind::MediaUpload { related_to, .. }
                    if *related_to == message);
            if of_it && send_queue::given_up(request.error.as_ref()) {
                store
                    .update_send_queue_request_status(
                        &room.room_id,
                        &request.transaction_id,
                        Some(taken_over()),
                    )
                    .await
                    .context(marking)?;
            }
        }
    }
    Ok(())
}

/// How long to wait before the homeserver is asked again about what it did
/// not answer: the first time, and at most.
const ASK_AGAIN: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 5 });
const ASK_AGAIN_LONGEST: Duration = Duration::from_secs(300);

/// How often it is asked before a reaction goes without an answer: nothing
/// else of its room does until then.
const ASKED_AT_MOST: usize = 3;

/// Asks the homeserver about every reaction taken over, and lets go those it
/// does not have. Those it does not answer about go as well: the send queue
/// tries them until they get through, and lets the others of the room go
/// first. Ends when none is left.
pub(super) async fn look_for_reactions(active: Arc<Active>) {
    let mut wait = ASK_AGAIN;
    for asked in 1.. {
        active.client.http_client().until_session_valid().await;
        let silent = match look(&active, asked >= ASKED_AT_MOST).await {
            Ok(Asked::All) => return,
            Ok(left) => left == Asked::Silent,
            Err(error) => {
                tracing::warn!(%error, "could not look for the reactions taken over");
                false
            }
        };
        sleep(wait).await;
        wait = (wait * 2).min(ASK_AGAIN_LONGEST);
        if silent {
            // Not while there is no connection.
            active.client.next_sync_response().await;
        }
    }
}

/// What came of asking for every reaction once.
#[derive(PartialEq)]
enum Asked {
    /// None is left to ask for.
    All,
    /// The homeserver was too busy to say, of one at least.
    Busy,
    /// Nobody answered, of one at least.
    Silent,
}

/// Looks for each reaction once. Asked for the `last` time, one without an
/// answer goes.
async fn look(active: &Active, last: bool) -> Result<Asked> {
    let reading = "reading the send queue";
    let store = active.client.state_store();
    let mut asked = Asked::All;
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
                // A homeserver that takes it twice shows it twice, which is
                // better than not at all.
                Err(error) if last => {
                    tracing::warn!(%error, "a reaction goes, maybe for the second time");
                    false
                }
                Err(error) => {
                    tracing::debug!(%error, "could not ask for a reaction");
                    if error.as_client_api_error().is_none() {
                        asked = Asked::Silent;
                    } else if asked == Asked::All {
                        asked = Asked::Busy;
                    }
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
    Ok(asked)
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
        sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    };

    use dirac_protocol::timeline::{SendState, SendWaitReason};
    use matrix_sdk::{
        ruma::{
            MilliSecondsSinceUnixEpoch, OwnedMxcUri, events::AnyMessageLikeEventContent, serde::Raw,
        },
        send_queue::{LocalEcho, LocalEchoContent},
    };
    use matrix_sdk_base::store::{
        ChildTransactionId, FinishUploadThumbnailInfo, SentMediaInfo, SentRequestKey,
        SerializableEventContent,
    };
    use matrix_sdk_ui::timeline::EventSendState;
    use serde_json::json;

    use super::*;
    use crate::{
        account::{
            AccountBackend, Phase,
            auth::{
                RETIRED_KEYS_KEPT, erase, retired_keys,
                tests::{
                    carried, replace_login, replaced_days_ago, signed_in, start_on, unread_for_days,
                },
            },
            fake,
        },
        app::Cleanup,
        host::native::DirHost,
        store_conversion::{encrypt_folder, open_database},
        store_key::StoreKey,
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

        /// The same, with everything it keeps encrypted with `key` once the
        /// app closed.
        async fn keyed(key: &StoreKey) -> Self {
            let replaced = Self::new().await;
            encrypt_folder(&replaced.dir, key).expect("encrypted");
            let host = DirHost::new(&replaced.dir, "Dirac test").with_store_key(Some(key.clone()));
            Self {
                host: Arc::new(host),
                ..replaced
            }
        }

        async fn on(
            answer: impl Fn(&fake::Received) -> Option<(u16, Value)> + Send + Sync + 'static,
        ) -> Self {
            Self::after(answer, write).await
        }

        /// The same, having written what `write` does.
        async fn after(
            answer: impl Fn(&fake::Received) -> Option<(u16, Value)> + Send + Sync + 'static,
            write: impl AsyncFnOnce(&Active),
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
            for _ in 0..800 {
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

    /// Sends the message `id` again, as the user does.
    async fn retry(active: &Active, room: &str, id: &str) {
        let echoes = echoes(active, room).await;
        let echo = (echoes.iter())
            .find(|echo| *echo.transaction_id == *id)
            .expect("there");
        let room_id = RoomId::parse(room).unwrap();
        let along = active.queue_gate.waits.behind(&room_id, id.into());
        let handle = send_queue::send_handle(echo);
        handle.unwedge().await.expect("tried again");
        let room = active.client.get_room(&room_id).unwrap();
        send_queue::retry_taken_over(&room, &along).await.unwrap();
    }

    /// How each message of a room stands, as the timeline says it.
    async fn states(active: &Active, room: &str) -> Vec<(String, &'static str)> {
        let room_id = RoomId::parse(room).unwrap();
        let mut states = Vec::new();
        for echo in echoes(active, room).await {
            let LocalEchoContent::Event { send_error, .. } = &echo.content else {
                continue;
            };
            if !send_queue::shows_message(&echo) {
                continue;
            }
            let state = match send_error {
                Some(error) => EventSendState::SendingFailed {
                    error: Arc::new(matrix_sdk::Error::SendQueueWedgeError(Box::new(
                        error.clone(),
                    ))),
                    is_recoverable: false,
                },
                None => EventSendState::NotSentYet { progress: None },
            };
            let handle = send_queue::send_handle(&echo);
            let since = handle.created_at.0.into();
            let queue = active.queue_gate.waits.of(&room_id);
            let shown = send_queue::shown_state(&state, since, Some(&echo.transaction_id), &queue);
            let shown = match shown {
                SendState::Failed { .. } => "failed",
                SendState::Waiting {
                    reason: SendWaitReason::Earlier,
                    ..
                } => "waits",
                _ => "goes",
            };
            states.push((echo.transaction_id.to_string(), shown));
        }
        states
    }

    /// The same, as the test writes it.
    fn standing(of: &[(&str, &'static str)]) -> Vec<(String, &'static str)> {
        of.iter()
            .map(|(id, state)| ((*id).to_owned(), *state))
            .collect()
    }

    /// Everything is there once, in the order written; what shows no message
    /// went, and a message goes only when it is sent again.
    async fn all_is_there(replaced: &Replaced, active: &Active) {
        let mut ahead = replaced.wait_sent(3).await;
        ahead.sort();
        assert_eq!(ahead, ["deletion", "reaction", "vote"], "by themselves");
        assert_eq!(
            shown(&echoes(active, HALL).await),
            [
                ("first".to_owned(), failed()),
                ("second".to_owned(), failed())
            ]
        );
        assert_eq!(
            states(active, HALL).await,
            standing(&[("first", "failed"), ("second", "waits")])
        );
        assert_eq!(
            shown(&echoes(active, YARD).await),
            [
                ("edit".to_owned(), failed()),
                ("uploaded".to_owned(), failed()),
                ("event".to_owned(), failed())
            ]
        );
        assert_eq!(
            states(active, YARD).await,
            standing(&[
                ("edit", "waits"),
                ("uploaded", "waits"),
                ("event", "failed")
            ])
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

        retry(active, HALL, "first").await;
        let sent = replaced.wait_sent(5).await;
        assert_eq!(sent[3..], ["first", "second"], "{sent:?}");
        retry(active, YARD, "event").await;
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

    /// Waits until the database `which` of a closed account is closed too,
    /// which happens a moment later.
    async fn closed(dir: &Path, which: &str) {
        let start = dir.join(which);
        let open = || {
            // Where the system does not list them, a moment has to do.
            let files = std::fs::read_dir("/proc/self/fd").ok()?;
            let mut files = files.filter_map(|file| std::fs::read_link(file.ok()?.path()).ok());
            Some(files.any(|file| {
                file.to_string_lossy()
                    .starts_with(&*start.to_string_lossy())
            }))
        };
        for _ in 0..200 {
            match open() {
                Some(true) => sleep(Duration::from_millis(50)).await,
                Some(false) => return,
                None => return sleep(Duration::from_secs(1)).await,
            }
        }
        panic!("still open: {:?}", list(dir));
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
        for step in STEPS {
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

    const STEPS: [&str; 6] = ["noted", "files", "request", "whole", "held", "settled"];

    /// A start that stopped, then one that cannot read the old stores, or
    /// only not their files, then one that can: nothing goes by itself but
    /// what shows no message, what the user sends and deletes in between is
    /// not there again, and everything else is.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stopped_and_then_not_readable_nothing_goes_by_itself_or_twice() {
        for (step, which) in STEPS
            .into_iter()
            .flat_map(|step| [(step, "matrix-sdk-state"), (step, "matrix-sdk-media")])
        {
            let case = format!("{step}, without {which}");
            let replaced = Replaced::new().await;
            replaced.host.save(hooks::STOP, step).await.unwrap();
            let (account, phase) = replaced.start().await;
            assert!(!matches!(phase, Phase::Active(_)), "{case}: not stopped");
            drop(phase);
            account.shutdown().await;
            drop(account);
            closed(&replaced.old, which).await;

            let aside = replaced.dir.join("aside");
            std::fs::create_dir(&aside).unwrap();
            for name in list(&replaced.old) {
                if name.starts_with(which) {
                    std::fs::rename(replaced.old.join(&name), aside.join(&name)).unwrap();
                }
            }
            let unreadable = replaced.old.join(format!("{which}.sqlite3"));
            std::fs::create_dir(&unreadable).unwrap();

            let (account, active) = replaced.started().await;
            let quiet = Duration::from_millis(1500);
            sleep(quiet).await;
            let acts = ["deletion", "reaction", "vote"];
            let sent = replaced.sent();
            assert!(
                sent.iter().all(|id| acts.contains(&&**id)),
                "{case}: {sent:?}"
            );
            // What is here is the user's: they delete one and send the rest.
            let mut deleted = false;
            for room in [HALL, YARD] {
                if active
                    .client
                    .get_room(&RoomId::parse(room).unwrap())
                    .is_none()
                {
                    continue;
                }
                let here = echoes(&active, room).await;
                if let Some(second) = here.iter().find(|echo| *echo.transaction_id == *"second") {
                    deleted = send_queue::send_handle(second).abort().await.unwrap();
                    assert!(deleted, "{case}");
                }
                retry_all(&active, room).await;
            }
            sleep(quiet).await;
            drop(active);
            account.shutdown().await;
            drop(account);
            closed(&replaced.old, which).await;

            if unreadable.exists() {
                std::fs::remove_dir(&unreadable).unwrap();
                for name in list(&aside) {
                    std::fs::rename(aside.join(&name), replaced.old.join(&name)).unwrap();
                }
            } else {
                // All of it was here whole before, its files too.
                let whole = which == "matrix-sdk-media" && matches!(step, "held" | "settled");
                assert!(whole && replaced.trimmed(), "{case}");
            }
            let (account, active) = replaced.started().await;
            sleep(quiet).await;
            for room in [HALL, YARD] {
                retry_all(&active, room).await;
            }
            sleep(quiet).await;
            let mut sent = replaced.sent();
            sent.sort();
            let mut all = vec![
                "deletion", "edit", "event", "first", "reaction", "second", "uploaded", "vote",
            ];
            if deleted {
                all.retain(|id| *id != "second");
            }
            assert_eq!(sent, all, "{case}");
            assert!(replaced.trimmed(), "{case}: {:?}", list(&replaced.old));
            drop(active);
            account.shutdown().await;
            let _ = std::fs::remove_dir_all(&replaced.dir);
        }
    }

    /// Sends what failed in a room again, if anything did.
    async fn retry_all(active: &Active, room: &str) {
        for echo in echoes(active, room).await {
            let failed = match &echo.content {
                LocalEchoContent::Event { send_error, .. } => send_error.is_some(),
                _ => false,
            };
            if failed && send_queue::shows_message(&echo) {
                let handle = send_queue::send_handle(&echo);
                handle.unwedge().await.expect("tried again");
            }
        }
    }

    /// A file that was uploaded, or whose thumbnail was, as the app closed
    /// waits for the user like any message, and what was written after it
    /// waits behind it; what shows no message does not.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_file_uploaded_already_does_not_go_by_itself() {
        for uploaded in ["thumbnail", "picture"] {
            let replaced = Replaced::after(answer, async |active| {
                write(active).await;
                let store = active.client.state_store();
                let yard = RoomId::parse(YARD).unwrap();
                for id in ["thumbnail", "picture"] {
                    let uri = OwnedMxcUri::from(format!("mxc://example.org/{id}"));
                    store
                        .mark_dependent_queued_requests_as_ready(
                            &yard,
                            id.into(),
                            SentRequestKey::Media(SentMediaInfo {
                                file: MediaSource::Plain(uri),
                                thumbnail: None,
                            }),
                        )
                        .await
                        .unwrap();
                    store
                        .remove_send_queue_request(&yard, id.into())
                        .await
                        .unwrap();
                    // The upload of the picture had a request of its own.
                    store
                        .remove_dependent_queued_request(&yard, &id.to_owned().into())
                        .await
                        .unwrap();
                    if id == uploaded {
                        break;
                    }
                }
            })
            .await;
            let (account, active) = replaced.started().await;
            let mut ahead = replaced.wait_sent(3).await;
            ahead.sort();
            assert_eq!(ahead, ["deletion", "reaction", "vote"], "{uploaded}");
            let here = shown(&echoes(&active, YARD).await);
            assert!(here.iter().all(|(_, error)| *error == failed()), "{here:?}");
            assert_eq!(here.len(), 3, "{uploaded}: {here:?}");
            retry(&active, YARD, "event").await;
            let sent = replaced.wait_sent(6).await;
            assert_eq!(sent[3..], ["event", "edit", "uploaded"], "{uploaded}");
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

        std::fs::remove_dir(&files).unwrap();
        std::fs::rename(&aside, &files).unwrap();
        let (account, active) = replaced.started().await;
        all_is_there(&replaced, &active).await;
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&replaced.dir);
    }

    /// The databases in `dir`, by name: what a start finds of a login's.
    fn databases(dir: &Path) -> BTreeMap<String, Vec<u8>> {
        list(dir)
            .into_iter()
            .filter(|name| name.ends_with(".sqlite3"))
            .map(|name| {
                let bytes = std::fs::read(dir.join(&name)).unwrap();
                (name, bytes)
            })
            .collect()
    }

    /// The same where the stores are encrypted, the old ones and the new.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn what_was_not_sent_is_taken_over_between_encrypted_stores() {
        let replaced = Replaced::keyed(&StoreKey::generate().unwrap()).await;
        let old = databases(&replaced.old);
        for name in ["matrix-sdk-state.sqlite3", "matrix-sdk-media.sqlite3"] {
            assert!(!old[name].starts_with(b"SQLite format 3"), "{name}");
        }
        let (account, active) = replaced.started().await;
        all_is_there(&replaced, &active).await;
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&replaced.dir);
    }

    /// Old stores that the key does not open stay as they are, byte for byte,
    /// while the account runs; what is in them is there once they open.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn encrypted_stores_without_their_key_stay_as_they_are() {
        let key = StoreKey::generate().unwrap();
        let replaced = Replaced::keyed(&key).await;
        let readable = databases(&replaced.old);
        let other = StoreKey::generate().unwrap().sdk_stores();
        for name in ["matrix-sdk-state.sqlite3", "matrix-sdk-media.sqlite3"] {
            let path = replaced.old.join(name);
            std::fs::remove_file(&path).unwrap();
            let database = open_database(&path, Some(&other)).expect("made");
            database
                .execute_batch("CREATE TABLE kept (id INTEGER)")
                .unwrap();
        }
        let unreadable = databases(&replaced.old);
        for _ in 0..2 {
            let (account, active) = replaced.started().await;
            let store = active.client.state_store();
            let rooms = store.load_rooms_with_unsent_requests().await.unwrap();
            assert!(rooms.is_empty(), "{rooms:?}");
            drop(active);
            account.shutdown().await;
            assert!(databases(&replaced.old) == unreadable, "changed");
        }
        for (name, bytes) in &readable {
            std::fs::write(replaced.old.join(name), bytes).unwrap();
        }
        let (account, active) = replaced.started().await;
        all_is_there(&replaced, &active).await;
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&replaced.dir);
    }

    /// Stores that stay whole for what was not sent go with the account.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stores_that_stay_go_when_the_account_is_removed() {
        let replaced = Replaced::new().await;
        let state = replaced.old.join("matrix-sdk-state.sqlite3");
        std::fs::write(&state, "nothing that can be read").unwrap();
        let (account, active) = replaced.started().await;
        assert!(replaced.whole(), "{:?}", list(&replaced.old));
        drop(active);
        account.shutdown().await;
        drop(account);

        let host = replaced.host.as_ref();
        erase(host, "slot", &Cleanup::removal(), false)
            .await
            .unwrap();
        assert!(!replaced.old.exists(), "{:?}", list(&replaced.old));
        let me = "@me:example.org";
        let keys = retired_keys(host, "slot", me, "https://example.org", None).await;
        assert!(keys.unwrap().is_empty());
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
            // Its keys are carried meanwhile.
            let host = replaced.host.as_ref();
            let me = "@me:example.org";
            let keys = retired_keys(host, "slot", me, "https://example.org", None).await;
            assert_eq!(keys.unwrap().len(), 1, "its keys are out of reach");
            drop(active);
            account.shutdown().await;
        };
        replaced_days_ago(replaced.host.as_ref(), days_kept() + 1).await;
        stays().await;
        unread_for_days(replaced.host.as_ref(), days_kept() - 1).await;
        stays().await;
        unread_for_days(replaced.host.as_ref(), days_kept() + 1).await;
        // Not before its keys were carried.
        stays().await;
        carried(replaced.host.as_ref()).await;
        let (account, active) = replaced.started().await;
        assert!(!state.exists(), "{:?}", list(&replaced.old));
        assert!(replaced.old.join("matrix-sdk-crypto.sqlite3").exists());
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&replaced.dir);
    }

    /// Deleting the first of a room sends nothing: the next stands there as
    /// not sent, and waits for the user. What they write now waits behind it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn deleting_the_first_leaves_the_next_to_the_user() {
        let replaced = Replaced::new().await;
        let (account, active) = replaced.started().await;
        replaced.wait_sent(3).await;
        let first = echoes(&active, HALL).await.remove(0);
        assert_eq!(*first.transaction_id, *"first");
        assert!(send_queue::send_handle(&first).abort().await.unwrap());
        let hall = active
            .client
            .get_room(&RoomId::parse(HALL).unwrap())
            .expect("the room is known");
        let text = json!({ "msgtype": "m.text", "body": "new" });
        let handle = hall
            .send_queue()
            .send_raw(
                Raw::from_json(serde_json::value::to_raw_value(&text).unwrap()),
                "m.room.message".to_owned(),
            )
            .await
            .unwrap();
        let new = handle.transaction_id().to_string();
        assert_eq!(replaced.wait_sent(4).await.len(), 3, "something went");
        assert_eq!(
            states(&active, HALL).await,
            standing(&[("second", "failed"), (&new, "waits")])
        );
        retry(&active, HALL, "second").await;
        assert_eq!(replaced.wait_sent(5).await[3..], ["second".to_owned(), new]);
        drop((first, handle, hall));
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&replaced.dir);
    }

    /// An edit of a message sent before, about to be queued as the app
    /// closed, stands where it was written, and waits for the user.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_edit_of_a_sent_message_does_not_go_ahead() {
        let replaced = Replaced::after(answer, async |active| {
            write(active).await;
            let store = active.client.state_store();
            let hall = RoomId::parse(HALL).unwrap();
            let QueuedRequestKind::Event { content, .. } = text("better") else {
                unreachable!()
            };
            store
                .save_dependent_queued_request(
                    &hall,
                    "sent".into(),
                    ChildTransactionId::from("better".to_owned()),
                    hours_ago(2),
                    DependentQueuedRequestKind::EditEvent {
                        new_content: content.clone(),
                        extra_content: None,
                    },
                )
                .await
                .unwrap();
            store
                .mark_dependent_queued_requests_as_ready(
                    &hall,
                    "sent".into(),
                    SentRequestKey::Event {
                        event_id: OwnedEventId::try_from("$sent").unwrap(),
                        event: content.clone().into_raw().0,
                        event_type: "m.room.message".to_owned(),
                    },
                )
                .await
                .unwrap();
        })
        .await;
        let (account, active) = replaced.started().await;
        assert_eq!(replaced.wait_sent(4).await.len(), 3, "the edit went");
        assert_eq!(
            states(&active, HALL).await,
            standing(&[
                ("better", "failed"),
                ("first", "waits"),
                ("second", "waits")
            ])
        );
        let edit = active.timelines.sent_content("better").expect("kept");
        assert_eq!(edit["m.relates_to"]["event_id"], "$sent");
        assert_eq!(edit["m.new_content"]["body"], "better");
        retry(&active, HALL, "better").await;
        let sent = replaced.wait_sent(6).await;
        assert_eq!(sent[3..], ["better", "first", "second"]);
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&replaced.dir);
    }

    /// The homeserver does not answer about a reaction, nor take it: it is
    /// not asked for ever, and what the user sends again goes meanwhile. Once
    /// the homeserver is there again, the reaction arrives.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_reaction_nobody_answers_about_arrives_later() {
        arrives_later(|path| path.contains("/relations/") || path.contains("/m.reaction/")).await;
    }

    /// The same while the homeserver does not answer anything.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_reaction_arrives_when_the_homeserver_was_away() {
        arrives_later(|_| true).await;
    }

    /// Signs in again while the homeserver fails at the requests `away` tells
    /// by their path, and then no longer.
    async fn arrives_later(away: fn(&str) -> bool) {
        let asked = Arc::new(AtomicUsize::new(0));
        let back = Arc::new(AtomicBool::new(false));
        let taken = Arc::new(AtomicUsize::new(0));
        let replaced = Replaced::on({
            let (asked, back, taken) = (asked.clone(), back.clone(), taken.clone());
            move |received| {
                let path = received.path.as_str();
                // Until the login is replaced, everything is answered.
                if path.contains("/relations/") {
                    asked.fetch_add(1, Ordering::SeqCst);
                }
                let fails = asked.load(Ordering::SeqCst) > 0 && !back.load(Ordering::SeqCst);
                if fails && away(path) {
                    return Some((502, json!({})));
                }
                if path.contains("/m.reaction/") {
                    taken.fetch_add(1, Ordering::SeqCst);
                }
                answer(received)
            }
        })
        .await;
        let all_away = away("/sync");
        let (account, active) = replaced.started().await;
        let wait = async |what: &str, done: &dyn Fn() -> bool| {
            for _ in 0..1600 {
                if done() {
                    return;
                }
                matrix_sdk::sleep::sleep(std::time::Duration::from_millis(25)).await;
            }
            panic!("{what}: {:?}", replaced.sent());
        };
        let tried = |id: &str| replaced.sent().iter().filter(|sent| *sent == id).count();
        if all_away {
            // The homeserver is asked again once sync has an answer.
            wait("nothing was tried again", &|| tried("deletion") > 2).await;
            assert!(asked.load(Ordering::SeqCst) > 0);
        } else {
            wait("the reaction never went", &|| tried("reaction") > 0).await;
            assert!(asked.load(Ordering::SeqCst) >= ASKED_AT_MOST);
            retry(&active, HALL, "first").await;
            wait("the reaction held up its room", &|| tried("second") > 0).await;
        }
        assert_eq!(taken.load(Ordering::SeqCst), 0);
        back.store(true, Ordering::SeqCst);
        wait("the reaction did not arrive", &|| {
            taken.load(Ordering::SeqCst) == 1
        })
        .await;
        matrix_sdk::sleep::sleep(std::time::Duration::from_millis(500)).await;
        assert_eq!(taken.load(Ordering::SeqCst), 1, "it went twice");
        let told = active.dropped.get();
        assert!(told.is_empty(), "{told:?}");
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
