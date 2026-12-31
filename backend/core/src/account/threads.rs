//! The `threads` stream: the threads of one room, keyed by the event each
//! starts at.
//!
//! The threads the room's events show come first: what the event cache
//! holds when the stream starts, and what arrives after. The homeserver's
//! list of the room's threads, each root with its latest reply bundled
//! (`/threads`), joins when it answers: the threads active last, and more as
//! the UI asks for them (`threads.more`, see [`listing`]). It is read again
//! after a sync that skipped part of the room. For a thread the event cache knows, its
//! root and its latest reply are read from there, with their edits and
//! removals; the homeserver's list stands in for what the cache does not
//! hold. Whatever the stream asks the homeserver for (the list, a root, a
//! thread's replies) is asked for beside the stream, which goes on showing
//! and following what it has meanwhile.
//!
//! The first snapshot is partial: what this device holds, in the event
//! cache's memory and its store, and what an earlier stream of the room
//! learned in this run (`KeptThreads`), which also says whether the list has
//! to be asked for again at all. The UI adds it to what it shows and removes
//! nothing. Changes follow. Once the stream has every thread of the
//! homeserver's list and nothing more is asked, a complete snapshot comes,
//! which the UI takes as the list. What could not be asked for is asked
//! again by itself, the list too (`Again`).

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};

use dirac_protocol::{
    BackendError,
    rooms::RoomParams,
    timeline::{EventSummary, RoomThread, ThreadUnread, ThreadsListed},
};
use eyeball_im::VectorDiff;
use futures_util::{StreamExt, stream::FuturesUnordered};
use matrix_sdk::{
    Room,
    deserialized_responses::TimelineEvent,
    event_cache::{RoomEventCache, RoomEventCacheUpdate},
    room::{IncludeRelations, ListThreadsOptions, RelationsOptions},
    ruma::{
        EventId, OwnedEventId, OwnedRoomId, OwnedTransactionId, OwnedUserId, RoomId, UInt,
        api::Direction, events::relation::RelationType, time::Instant,
    },
    send_queue::{LocalEcho, LocalEchoContent, RoomSendQueueUpdate},
    sleep::sleep,
};
use serde_json::{Value, json};
use tokio::sync::{
    broadcast::{self, error::RecvError},
    mpsc, oneshot,
};

use super::{
    Active,
    mentions::{came_encrypted, edit_copy, event_copy, replacement_of},
    replies::{self, Outcome},
    rooms::body_from_raw,
    unread::{self, Counts, Touch},
    walks::{Walk, page_config},
};
use crate::{
    conn::{Connection, Emitter},
    error::{Context, Result},
    util::{KeyedDiffer, in_own_task, raw_value, room_event_cache},
};
use listing::{Listing, More, PageOf};

mod listing;

/// How many of a thread's newest replies are asked for at a time when every
/// reply the stream knows of was removed.
const REFETCHED: u32 = 20;

/// How many after the first page.
const REFETCHED_NEXT: u32 = 100;

/// How many of an event's newest edits are asked for where the homeserver
/// bundled none.
const EDITS_FETCHED: u32 = 5;

/// How many events' edits are asked for at a time: the threads of a room can
/// be many, and nobody waits for the last of them.
const EDITS_AT_ONCE: usize = 3;

/// How long the homeserver's list, which may tell of the edits, is waited for
/// before they are asked for.
const LIST_WAIT: Duration = Duration::from_secs(10);

/// How often asking for an event's edits fails before other events' turn
/// comes nonetheless.
const EDITS_FAILURES: u32 = 4;

/// How many chunks of the event cache's store, before those in memory, the
/// stream reads for threads when it starts.
const STORED_CHUNKS: usize = 32;

/// How soon the event cache is asked again whether an event was removed after
/// it failed to say; twice as long each time, at most [`LOOK_AGAIN_MOST`].
const LOOK_AGAIN: Duration = Duration::from_secs(1);
const LOOK_AGAIN_MOST: Duration = Duration::from_secs(60);

/// How many rooms' threads are kept for the next stream of the room.
const KEPT_ROOMS: usize = 16;

/// What the last streams of a few rooms knew of their threads, for the next
/// stream of the same room in this run: it starts from there, and a thread
/// it showed before does not wait for the homeserver's list to show again.
/// The list is asked for again only where it may tell something new
/// ([`Listed`]).
#[derive(Default)]
pub(crate) struct KeptThreads {
    rooms: Mutex<VecDeque<(OwnedRoomId, Kept)>>,
    bundles: Mutex<Bundles>,
    /// The streams that run, which keep theirs when they end.
    running: Mutex<Vec<Running>>,
}

/// A stream of a room's threads, by its subscription.
#[derive(Clone)]
struct Running {
    room_id: OwnedRoomId,
    conn: Arc<Connection>,
    sub: u32,
}

/// Takes a stream off those that run once it has kept its threads.
struct Registered<'a> {
    kept: &'a KeptThreads,
    running: Running,
}

impl Drop for Registered<'_> {
    fn drop(&mut self) {
        let this = &self.running;
        let same = |other: &Running| other.sub == this.sub && Arc::ptr_eq(&other.conn, &this.conn);
        self.kept
            .running
            .lock()
            .unwrap()
            .retain(|other| !same(other));
    }
}

/// Of which events in its list of threads the homeserver gives the newest edit
/// with the event: one of those that came without an edit has none, and its
/// edits need not be asked for. Synapse does it for the roots and their latest
/// replies, Continuwuity for the roots alone, Tuwunel for neither. An edit seen
/// in the list tells, whichever homeserver it is.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Bundles {
    roots: bool,
    replies: bool,
}

impl Bundles {
    /// What a page of the list tells.
    fn see(&mut self, page: &[TimelineEvent]) {
        for root in page {
            let Some(root) = raw_value(root.raw()) else {
                continue;
            };
            self.roots |= bundled_edit(&root).is_some();
            self.replies |= root
                .pointer("/unsigned/m.relations/m.thread/latest_event")
                .is_some_and(|latest| bundled_edit(latest).is_some());
        }
    }
}

#[derive(Default)]
struct Kept {
    threads: BTreeMap<OwnedEventId, Known>,
    /// Where the stream was in the homeserver's list; none if it was still
    /// waiting for a page of it.
    listed: Option<(Listing, Listed)>,
    /// The newest event of the room when the stream last looked: a stream
    /// that finds what came after it on this device missed nothing.
    newest: Option<OwnedEventId>,
}

impl Kept {
    /// The events these threads show, or may show.
    fn events(&self) -> HashSet<OwnedEventId> {
        let of = |(root, known): (&OwnedEventId, &Known)| known.events(root);
        self.threads.iter().flat_map(of).collect()
    }
}

/// What the homeserver's list of a room's threads was read under. While it
/// is the same, the syncs told whatever happened in the room's threads since:
/// a stream that runs does not ask again either.
#[derive(Clone, Debug, Default, PartialEq)]
struct Listed {
    /// The last gap a sync left in the room.
    gap: Option<String>,
    /// The users the account ignores: a homeserver can leave out what they
    /// wrote.
    ignored: Vec<OwnedUserId>,
}

impl KeptThreads {
    /// Registers a stream of the room, once those that were closed before it
    /// have kept what they knew: a list closed and opened again at the same
    /// moment goes on where it was.
    async fn after_closed(&self, room_id: &OwnedRoomId, emitter: &Emitter) -> Registered<'_> {
        let running = Running {
            room_id: room_id.clone(),
            conn: emitter.connection(),
            sub: emitter.subscription(),
        };
        let before = {
            let mut all = self.running.lock().unwrap();
            let before: Vec<_> = all
                .iter()
                .filter(|r| r.room_id == *room_id)
                .cloned()
                .collect();
            all.push(running.clone());
            before
        };
        let registered = Registered {
            kept: self,
            running,
        };
        for stream in before {
            stream.conn.closed_sub_ended(stream.sub).await;
        }
        registered
    }

    /// What was kept of a room's threads, ready for a new stream: what was
    /// being asked when the last stream ended was dropped with it, so it is
    /// asked again.
    fn take(&self, room_id: &OwnedRoomId) -> Kept {
        let mut kept = self.rooms.lock().unwrap();
        let Some(at) = kept.iter().position(|(id, _)| id == room_id) else {
            return Kept::default();
        };
        let (_, mut room) = kept.remove(at).expect("found");
        for known in room.threads.values_mut() {
            known.asking = false;
            known.failed = false;
            if known.root.is_none() {
                known.fetched = false;
            }
            known.edits_asked.clear();
        }
        room
    }

    fn keep(&self, room_id: OwnedRoomId, room: Kept) {
        let mut kept = self.rooms.lock().unwrap();
        kept.retain(|(id, _)| *id != room_id);
        kept.push_back((room_id, room));
        while kept.len() > KEPT_ROOMS {
            kept.pop_front();
        }
    }
}

/// The `threads` streams that run, by room, for `threads.more` to reach them.
#[derive(Default)]
pub(crate) struct Listings(Mutex<Vec<(OwnedRoomId, mpsc::UnboundedSender<More>)>>);

impl Listings {
    /// What is asked of a stream of the room that starts now, until it drops
    /// the receiver.
    fn listen(&self, room_id: OwnedRoomId) -> mpsc::UnboundedReceiver<More> {
        let (asks, asked) = mpsc::unbounded_channel();
        let mut streams = self.0.lock().unwrap();
        streams.retain(|(_, stream)| !stream.is_closed());
        streams.push((room_id, asks));
        asked
    }

    /// Asks the room's streams for more. Gives their answers.
    fn more(&self, room_id: &RoomId) -> Vec<oneshot::Receiver<Result<bool>>> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .filter(|(id, _)| id == room_id)
            .filter_map(|(_, stream)| {
                let (more, answer) = oneshot::channel();
                stream.send(more).ok().map(|()| answer)
            })
            .collect()
    }
}

/// A stream's threads, kept for the next stream of the room when it ends.
struct Keeping<'a> {
    kept: &'a KeptThreads,
    room_id: OwnedRoomId,
    threads: BTreeMap<OwnedEventId, Known>,
    listing: Listing,
    listed: Listed,
    newest: Option<OwnedEventId>,
}

impl Drop for Keeping<'_> {
    fn drop(&mut self) {
        let listing = std::mem::take(&mut self.listing);
        let listed = std::mem::take(&mut self.listed);
        let room = Kept {
            threads: std::mem::take(&mut self.threads),
            listed: listing.rests().then_some((listing, listed)),
            newest: self.newest.take(),
        };
        self.kept.keep(self.room_id.clone(), room);
    }
}

/// What the stream knows of one thread besides what the event cache holds.
#[derive(Default)]
struct Known {
    /// The root, as the homeserver's list or a fetch gave it.
    root: Option<TimelineEvent>,
    /// The latest reply, as the homeserver's list bundled it with the root,
    /// or as the homeserver gave it when the replies known were removed.
    latest: Option<TimelineEvent>,
    /// The newest reply that came in while the stream ran, or that the
    /// device held when it started.
    seen: Option<TimelineEvent>,
    /// The latest reply (or the latest edit of it) by the event cache's own
    /// summary of the thread.
    pointed: Option<OwnedEventId>,
    /// The root was asked for once, whatever came of it.
    fetched: bool,
    /// The homeserver was asked for the thread's replies and had none that
    /// were not removed; asked again when a reply comes.
    emptied: bool,
    /// The homeserver is being asked for the thread's replies.
    asking: bool,
    /// Asking for the thread's replies failed, and they are asked for again;
    /// or the homeserver never came to an end of them, and they are asked for
    /// again when a reply comes.
    failed: bool,
    /// The edits of the root and of the latest reply the list read, so that
    /// removing one has the thread looked at again.
    edits: Vec<OwnedEventId>,
    /// Of the root and the latest reply, those whose edits this device may
    /// lack: see [`edits_for`].
    edits_unsure: Vec<OwnedEventId>,
    /// The events whose edits the homeserver is being asked for, and how
    /// often that failed.
    edits_asked: HashMap<OwnedEventId, u32>,
    /// The events whose edits it was asked for once, whatever came of it.
    edits_told: HashSet<OwnedEventId>,
    /// The latest reply the homeserver's list gave with the root, if it gave
    /// the root: see [`Bundles`].
    listed: Option<Option<OwnedEventId>>,
    /// The edits the homeserver gave of the root and of each latest reply, also
    /// of one that is no longer the latest: they are not asked for again, and
    /// it shows again once the replies after it are removed.
    edits_fetched: Vec<TimelineEvent>,
    /// What the stream shows for the thread; `None` while it has no reply
    /// to show.
    shown: Option<RoomThread>,
}

impl Known {
    /// The events this thread, which starts at `root`, shows or may show.
    fn events(&self, root: &EventId) -> Vec<OwnedEventId> {
        let mut ids = vec![root.to_owned()];
        let copies = [&self.root, &self.latest, &self.seen];
        for copy in copies.into_iter().flatten() {
            ids.extend(copy.event_id().map(ToOwned::to_owned));
            let edit = raw_value(copy.raw())
                .and_then(|json| event_id_of(json.pointer("/unsigned/m.relations/m.replace")?));
            ids.extend(edit);
        }
        ids.extend(
            self.edits_fetched
                .iter()
                .filter_map(|edit| edit.event_id().map(ToOwned::to_owned)),
        );
        ids
    }

    /// Whether the row shows text of an event that is among the `removed`.
    fn shows_any_of(&self, root: &OwnedEventId, removed: &HashSet<OwnedEventId>) -> bool {
        let Some(shown) = &self.shown else {
            return false;
        };
        let reads = |event: &EventSummary| {
            !matches!(
                event.body,
                dirac_protocol::timeline::EventBody::Redacted { .. }
            )
        };
        let latest = shown.latest.event_id.as_deref();
        shown.root.as_ref().is_some_and(reads) && removed.contains(root)
            || reads(&shown.latest) && removed.iter().any(|id| Some(id.as_str()) == latest)
            || self.edits.iter().any(|edit| removed.contains(edit))
    }
}

/// The events of kept threads of which the event cache could not say whether
/// they were removed (its store failed). Nothing is made of that: the row of
/// such a thread stays as it was last shown, and the cache is asked again.
#[derive(Default)]
struct Unsure {
    events: HashSet<OwnedEventId>,
    /// How often the cache was asked again.
    times: u32,
    /// When it is asked next.
    next: Option<Instant>,
}

impl Unsure {
    /// The cache was asked about each of `events`, and failed to say.
    fn wait(&mut self, events: HashSet<OwnedEventId>) {
        self.next = (!events.is_empty()).then(|| {
            let wait = LOOK_AGAIN.saturating_mul(1 << self.times.min(16));
            Instant::now() + wait.min(LOOK_AGAIN_MOST)
        });
        self.times += 1;
        self.events = events;
    }

    /// Waits until the cache is to be asked again; forever if it is not.
    async fn due(&self) {
        match self.next {
            Some(at) => sleep(at.saturating_duration_since(Instant::now())).await,
            None => std::future::pending().await,
        }
    }

    /// The events to leave out where a row is worked out anew: those
    /// `removed`, and the unsure, so that no removed text comes back.
    fn left_out(&self, removed: &HashSet<OwnedEventId>) -> HashSet<OwnedEventId> {
        removed.union(&self.events).cloned().collect()
    }

    /// Whether the row of a thread stays as it is: something in it is unsure,
    /// and nothing it shows is known to be `removed`.
    fn holds(&self, root: &OwnedEventId, known: &Known, removed: &HashSet<OwnedEventId>) -> bool {
        !self.events.is_empty()
            && known.events(root).iter().any(|id| self.events.contains(id))
            && !known.shows_any_of(root, removed)
    }
}

/// The `m.relates_to` of an event's content, as far as threads care.
struct Relation {
    rel_type: String,
    event_id: OwnedEventId,
}

fn relation(event: &Value) -> Option<Relation> {
    let relates_to = event.pointer("/content/m.relates_to")?;
    Some(Relation {
        rel_type: relates_to.get("rel_type")?.as_str()?.to_owned(),
        event_id: EventId::parse(relates_to.get("event_id")?.as_str()?).ok()?,
    })
}

/// The thread an event is a reply in.
fn thread_of(event: &Value) -> Option<OwnedEventId> {
    relation(event)
        .filter(|relation| relation.rel_type == "m.thread")
        .map(|relation| relation.event_id)
}

/// The event a redaction removes.
fn redacts(event: &Value) -> Option<OwnedEventId> {
    if event.get("type")?.as_str()? != "m.room.redaction" {
        return None;
    }
    let id = event
        .get("redacts")
        .or_else(|| event.pointer("/content/redacts"))?
        .as_str()?;
    EventId::parse(id).ok()
}

fn removed(event: &Value) -> bool {
    event.pointer("/unsigned/redacted_because").is_some()
}

/// When the event was sent, by its own field: the SDK's timestamp of a
/// bundled reply is capped at its root's.
fn sent_at(event: &Value) -> u64 {
    event
        .get("origin_server_ts")
        .and_then(Value::as_u64)
        .unwrap_or_default()
}

fn event_id_of(event: &Value) -> Option<OwnedEventId> {
    EventId::parse(event.get("event_id")?.as_str()?).ok()
}

/// The newest edit of an event, as the homeserver bundled it with this copy.
fn bundled_edit(event: &Value) -> Option<&Value> {
    event.pointer("/unsigned/m.relations/m.replace")
}

/// Whether an edit has a new content, or may have one once it is decrypted.
fn may_say_something(edit: &Value) -> bool {
    edit["type"] == "m.room.encrypted" || replacement_of(edit).is_some()
}

/// Gives `event` the edit that came with another copy of it, where its own
/// copy came with none or an older one: the device's own copy can be older
/// than the homeserver's list, and the device may not hold that edit (a sync
/// can skip it).
fn take_bundled_edit(event: &mut Value, copy: &TimelineEvent) {
    if let Some(edit) = event_copy(copy).as_ref().and_then(bundled_edit)
        && bundled_edit(event)
            .is_none_or(|own| sent_at(own) < sent_at(edit) && may_say_something(edit))
    {
        event["unsigned"]["m.relations"]["m.replace"] = edit.clone();
    }
}

/// The event as removed, for an event whose removal the stream saw while
/// the copy at hand is older.
fn as_removed(event: &Value) -> Value {
    let mut removed = event.clone();
    removed["content"] = json!({});
    removed["unsigned"]["redacted_because"] = json!({});
    removed
}

/// The edits of an event: those the event cache holds and the one the
/// homeserver bundled with it, without those known to be removed.
fn edits_with_bundled(event: &Value, held: Vec<Value>, gone: &HashSet<OwnedEventId>) -> Vec<Value> {
    held.into_iter()
        .chain(event.pointer("/unsigned/m.relations/m.replace").cloned())
        .filter(|edit| event_id_of(edit).is_none_or(|id| !gone.contains(&id)))
        .collect()
}

/// The edits of the account's own messages that the send queue holds, which
/// they read as here as in their timeline (see `Timelines::queued_content`).
pub(super) struct QueuedEdits<'a>(
    pub(super) Option<&'a super::timeline::Timelines>,
    pub(super) Option<&'a str>,
);

impl QueuedEdits<'_> {
    /// `summary`, with the queued edit of the account's own message.
    fn summary(&self, event: &Value, edits: &[Value]) -> EventSummary {
        let mut shown = summary(event, edits);
        if let (Some(timelines), Some(own)) = (self.0, self.1)
            && !removed(event)
            && event.get("sender").and_then(Value::as_str) == Some(own)
        {
            let known: Vec<super::timeline::KnownEdit> = edits
                .iter()
                .filter(|edit| edit.get("sender") == event.get("sender"))
                .filter_map(|edit| {
                    Some((
                        edit.get("event_id")?.as_str()?.to_owned(),
                        edit.get("origin_server_ts").and_then(Value::as_u64),
                        edit.pointer("/content/m.new_content").cloned(),
                    ))
                })
                .collect();
            if let Some(content) = timelines.queued_content(
                event.get("event_id").and_then(Value::as_str),
                event
                    .pointer("/unsigned/transaction_id")
                    .and_then(Value::as_str),
                &known,
                false,
            ) {
                let mut edited = event.clone();
                edited["content"] = content;
                shown.body = body_from_raw(&edited);
            }
        }
        shown
    }
}

/// An event reduced for the list, as its latest edit reads: the newest of
/// its edits, whether the event cache holds it or the homeserver bundled it.
fn summary(event: &Value, edits: &[Value]) -> EventSummary {
    let mut shown = event.clone();
    if !removed(event) {
        let newest = edits
            .iter()
            .filter_map(|edit| {
                Some((
                    sent_at(edit),
                    super::mentions::replacement(event, edit)?.clone(),
                ))
            })
            .max_by_key(|(ts, _)| *ts)
            .map(|(_, content)| content);
        if let Some(content) = newest {
            shown["content"] = content;
        }
    }
    EventSummary {
        event_id: event
            .get("event_id")
            .and_then(Value::as_str)
            .map(str::to_owned),
        sender: event
            .get("sender")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        sender_profile: None,
        ts: event
            .get("origin_server_ts")
            .and_then(Value::as_u64)
            .unwrap_or_default(),
        body: body_from_raw(&shown),
        local: false,
        failed: false,
        shield: None,
    }
}

/// Decrypts again an event this device could not read when it came: its
/// key may have arrived since.
async fn readable(room: &Room, event: &mut TimelineEvent) {
    if !event.kind.is_utd() {
        return;
    }
    if let Ok(decrypted) = room
        .decrypt_event(event.raw().cast_ref_unchecked(), None)
        .await
        && !decrypted.kind.is_utd()
    {
        *event = decrypted;
    }
}

/// The edits of an event the event cache holds.
async fn edits_of(cache: &RoomEventCache, event_id: &EventId) -> Vec<TimelineEvent> {
    cache
        .find_event_relations(event_id, Some(vec![RelationType::Replacement]))
        .await
        .unwrap_or_default()
}

/// The newest of the replies the stream knows of for a thread that is not
/// removed, with when it was sent and whether it came encrypted. The event cache's copy of a reply says
/// whether it was removed; a copy that can be read wins over one that
/// cannot.
async fn newest_reply(
    room: &Room,
    cache: &RoomEventCache,
    root_id: &EventId,
    known: &mut Known,
    gone: &HashSet<OwnedEventId>,
) -> Option<(u64, Value, bool)> {
    let mut candidates = Vec::new();
    for event in [known.latest.as_mut(), known.seen.as_mut()]
        .into_iter()
        .flatten()
    {
        readable(room, event).await;
        candidates.push(event.clone());
    }
    if let Some(id) = &known.pointed
        && let Ok(Some(event)) = cache.find_event(id).await
    {
        // The summary names the latest edit of a reply when there is one.
        let target = raw_value(event.raw())
            .and_then(|json| relation(&json))
            .filter(|relation| relation.rel_type == "m.replace")
            .map(|relation| relation.event_id);
        match target {
            Some(target) => {
                if let Ok(Some(original)) = cache.find_event(&target).await {
                    candidates.push(original);
                }
            }
            None => candidates.push(event),
        }
    }
    let mut newest: Option<(u64, Value, bool)> = None;
    for candidate in candidates {
        let Some(id) = candidate.event_id().map(ToOwned::to_owned) else {
            continue;
        };
        if gone.contains(&id) {
            continue;
        }
        let held = cache.find_event(&id).await.ok().flatten();
        let copy = match &held {
            Some(held) if !held.kind.is_utd() || candidate.kind.is_utd() => held,
            Some(held) if raw_value(held.raw()).is_some_and(|json| removed(&json)) => held,
            _ => &candidate,
        };
        let Some(mut json) = event_copy(copy) else {
            continue;
        };
        let encrypted = came_encrypted(copy) || came_encrypted(&candidate);
        take_bundled_edit(&mut json, &candidate);
        if removed(&json) || thread_of(&json).as_deref() != Some(root_id) {
            continue;
        }
        let ts = sent_at(&json);
        if newest.as_ref().is_none_or(|(at, ..)| ts > *at) {
            newest = Some((ts, json, encrypted));
        }
    }
    newest
}

/// What the stream asks the homeserver for, beside the stream.
#[derive(Clone, Debug)]
enum Job {
    /// A page of the room's list of threads.
    List(PageOf),
    /// A root the event cache does not hold.
    Root(OwnedEventId),
    /// The newest replies of a thread that are not removed.
    Replies(OwnedEventId),
    /// The edits of a thread's root or latest reply (the thread's root
    /// first), where the event cache holds none and the homeserver bundled
    /// none: some homeservers bundle no edit with a thread's latest reply.
    Edits(OwnedEventId, OwnedEventId),
}

/// What the homeserver answered to a [`Job`].
enum Fetched {
    /// The threads, and the token of the next page.
    List(Vec<TimelineEvent>, Option<String>),
    Root(OwnedEventId, TimelineEvent),
    /// The replies found, and whether the homeserver came to an end: not
    /// where its pages lead in a circle.
    Replies(OwnedEventId, Vec<TimelineEvent>, bool),
    /// The thread's root, the event asked about, and the edits found.
    Edits(OwnedEventId, OwnedEventId, Vec<TimelineEvent>),
}

/// A [`Job`] that failed.
struct Failed {
    job: Job,
    /// How many times it failed in a row.
    times: u32,
    /// How long asking took, up to the failure.
    ran: Duration,
    error: Box<matrix_sdk::Error>,
}

/// The shortest and the longest wait before what failed is asked again.
const AGAIN_WAITS: (Duration, Duration) = (Duration::from_secs(1), Duration::from_secs(60));

/// What failed and is asked again: after a wait that doubles with every
/// failure, or the one the homeserver asked for; and at the room's next touch
/// where the homeserver was not reached, since a touch tells that it is. A
/// touch's early try does not count as a failure of its own: the wait after
/// it is the one it cut short, never a longer one, or a few touches while
/// the way to the homeserver is still broken would leave the next try a
/// minute away.
#[derive(Default)]
struct Again(Vec<Waiting>);

struct Waiting {
    job: Job,
    times: u32,
    at: Instant,
    /// No touch brings it forward to before this.
    earliest: Instant,
    unreached: bool,
    /// Brought forward by a touch.
    early: bool,
}

impl Again {
    /// Takes in what failed. False where the homeserver refused it for good:
    /// an event it does not have or does not show. Its list of threads and a
    /// thread's replies are asked for again in any case: without them the
    /// list stays as it is, a removed reply in it.
    fn take(&mut self, failed: &Failed) -> bool {
        let after = match replies::failure(&failed.error) {
            Outcome::Retry { after, .. } => after,
            _ if matches!(failed.job, Job::List(_) | Job::Replies(_)) => None,
            _ => return false,
        };
        let (shortest, longest) = AGAIN_WAITS;
        let doubled = shortest * 2u32.pow(failed.times.saturating_sub(1).min(10));
        let now = Instant::now();
        // The homeserver may still be at work on what it did not answer in
        // time: not asked again before as long has passed.
        let earliest = now + failed.ran;
        self.0.push(Waiting {
            job: failed.job.clone(),
            times: failed.times,
            at: earliest.max(now + after.unwrap_or(doubled.min(longest))),
            earliest,
            unreached: matches!(*failed.error, matrix_sdk::Error::Http(_))
                && failed.error.as_client_api_error().is_none(),
            early: false,
        });
        true
    }

    /// The room was touched.
    fn touched(&mut self) {
        let now = Instant::now();
        for waiting in self.0.iter_mut().filter(|waiting| waiting.unreached) {
            let soonest = now.max(waiting.earliest);
            if waiting.at > soonest {
                waiting.at = soonest;
                waiting.early = true;
            }
        }
    }

    /// The UI asked for more threads: the list is asked for at once.
    fn hurry_list(&mut self) {
        for waiting in &mut self.0 {
            if matches!(waiting.job, Job::List(_)) {
                waiting.at = waiting.earliest.max(Instant::now());
            }
        }
    }

    /// Edits are not asked for again here: see [`doubt_edits`].
    fn leave_edits(&mut self) {
        self.0
            .retain(|waiting| !matches!(waiting.job, Job::Edits(..)));
    }

    /// Whether the list of threads is among what failed.
    fn has_list(&self) -> bool {
        self.0
            .iter()
            .any(|waiting| matches!(waiting.job, Job::List(_)))
    }

    /// Waits until something is to be asked again, and gives it with how many
    /// times it failed, one less where a touch brought it forward: failing
    /// again, it waits as long as it would have. Dropped while it waits, it
    /// loses nothing.
    async fn due(&mut self) -> Vec<(Job, u32)> {
        let Some(first) = self.0.iter().map(|waiting| waiting.at).min() else {
            return std::future::pending().await;
        };
        sleep(first.saturating_duration_since(Instant::now())).await;
        let now = Instant::now().max(first);
        self.0
            .extract_if(.., |waiting| waiting.at <= now)
            .map(|waiting| {
                let times = waiting.times - u32::from(waiting.early && waiting.times > 0);
                (waiting.job, times)
            })
            .collect()
    }
}

/// Asks the homeserver. `times` is how many times this failed before.
async fn fetch(
    room: Room,
    gone: HashSet<OwnedEventId>,
    job: Job,
    times: u32,
) -> std::result::Result<Fetched, Failed> {
    let started = Instant::now();
    ask(&room, &gone, &job).await.map_err(|error| Failed {
        job,
        times: times + 1,
        ran: Instant::now().saturating_duration_since(started),
        error: Box::new(error),
    })
}

async fn ask(room: &Room, gone: &HashSet<OwnedEventId>, job: &Job) -> matrix_sdk::Result<Fetched> {
    match job {
        Job::List(page) => {
            let options = ListThreadsOptions {
                from: page.from.clone(),
                limit: Some(page.limit.into()),
                ..Default::default()
            };
            let page = room.list_threads(options).await?;
            Ok(Fetched::List(page.chunk, page.prev_batch_token))
        }
        Job::Root(id) => {
            let root = room.load_or_fetch_event(id, None).await?;
            Ok(Fetched::Root(id.clone(), root))
        }
        Job::Replies(id) => {
            // Page by page, newest first, until a reply that is not removed
            // turns up or the thread has no more; the thread keeps its row
            // meanwhile. After each page a pause as long as it took.
            let mut walk = Walk::of_replies(room.own_user_id(), room.room_id()).await;
            let mut from: Option<String> = None;
            let mut asked_from: HashSet<String> = HashSet::new();
            loop {
                let asked = Instant::now();
                let options = RelationsOptions {
                    from: from.clone(),
                    dir: Direction::Backward,
                    limit: Some(UInt::from(if from.is_none() {
                        REFETCHED
                    } else {
                        REFETCHED_NEXT
                    })),
                    include_relations: IncludeRelations::RelationsOfType(RelationType::Thread),
                    ..Default::default()
                };
                let page = room
                    .relations_with_config(id.clone(), options, page_config(&room.client()))
                    .await?;
                let took = Instant::now().saturating_duration_since(asked);
                let alive: Vec<TimelineEvent> = page
                    .chunk
                    .into_iter()
                    .filter(|reply| {
                        raw_value(reply.raw()).is_some_and(|json| {
                            !removed(&json)
                                && event_id_of(&json).is_none_or(|id| !gone.contains(&id))
                        })
                    })
                    .collect();
                let next = page.next_batch_token;
                let circle = next
                    .as_ref()
                    .is_some_and(|next| !asked_from.insert(next.clone()));
                if !alive.is_empty() || next.is_none() || circle {
                    walk.finish();
                    return Ok(Fetched::Replies(id.clone(), alive, !circle));
                }
                from = next;
                sleep(took).await;
                walk.answered();
            }
        }
        Job::Edits(root_id, id) => {
            let options = RelationsOptions {
                dir: Direction::Backward,
                limit: Some(UInt::from(EDITS_FETCHED)),
                include_relations: IncludeRelations::RelationsOfType(RelationType::Replacement),
                ..Default::default()
            };
            let edits = room.relations(id.clone(), options).await?.chunk;
            Ok(Fetched::Edits(root_id.clone(), id.clone(), edits))
        }
    }
}

/// The edits of an event the list shows: those the event cache holds, the
/// one the homeserver bundled, and those it gave when asked. Where the
/// event cache does not hold the event in the room's timeline and there is
/// no edit to go on, this device may lack one: an event held on its own (a
/// root's bundled latest reply) came without the edits made before, and some
/// homeservers bundle none. [`edits_to_ask`] then asks for them.
/// `encrypted`: whether the event came encrypted (see [`edit_copy`]).
async fn edits_for(
    cache: &RoomEventCache,
    event: &Value,
    id: &EventId,
    encrypted: bool,
    in_timeline: bool,
    known: &mut Known,
    gone: &HashSet<OwnedEventId>,
) -> Vec<Value> {
    let held = edits_of(cache, id).await;
    if !in_timeline
        && held.is_empty()
        && !bundled_edit(event).is_some_and(may_say_something)
        && !removed(event)
    {
        known.edits_unsure.push(id.to_owned());
    }
    let copy = |edit: &TimelineEvent| edit_copy(encrypted, edit);
    let fetched = known
        .edits_fetched
        .iter()
        .filter_map(copy)
        .filter(|edit| relation(edit).is_some_and(|relation| relation.event_id == id));
    let copies = held.iter().filter_map(copy).chain(fetched).collect();
    let mut edits = edits_with_bundled(event, copies, gone);
    // A bundled edit is as old as the copy of the event it came with (a
    // root's summary kept in the event cache, a reply fetched long ago): the
    // event cache says whether the edit was removed since, also where it
    // never held the edit itself. Where that cannot be read, the edit is left
    // out: older text in its place, never deleted text.
    if let Some(bundled) = event
        .pointer("/unsigned/m.relations/m.replace")
        .and_then(event_id_of)
        && cache.knows_deleted(&bundled).await.unwrap_or(true)
    {
        edits.retain(|edit| event_id_of(edit).as_ref() != Some(&bundled));
    }
    edits
}

/// A sync may have skipped edits: those of every thread are asked for again,
/// where the homeserver's list, read again, does not tell of them. What is
/// known of them stays.
fn doubt_edits(threads: &mut BTreeMap<OwnedEventId, Known>) {
    for known in threads.values_mut() {
        known.edits_asked.clear();
        known.edits_told.clear();
        known.listed = None;
    }
}

/// Whose edits the homeserver is asked for next: a few events at a time, each
/// once, of the threads the list shows, the one active last first. Not of those
/// its list of threads told of ([`Bundles`]).
fn edits_to_ask(threads: &mut BTreeMap<OwnedEventId, Known>, bundles: Bundles) -> Vec<Job> {
    let out: usize = threads
        .values()
        .map(|known| {
            let failures = known.edits_asked.values();
            failures.filter(|times| **times < EDITS_FAILURES).count()
        })
        .sum();
    let mut unsure: Vec<(u64, &OwnedEventId, OwnedEventId)> = Vec::new();
    for (root, known) in threads.iter() {
        let Some(shown) = &known.shown else {
            continue;
        };
        unsure.extend(
            known
                .edits_unsure
                .iter()
                .filter(|id| {
                    let told = match &known.listed {
                        Some(_) if *id == root => bundles.roots,
                        Some(Some(latest)) if *id == latest => bundles.replies,
                        _ => false,
                    };
                    !told && !known.edits_asked.contains_key(*id) && !known.edits_told.contains(*id)
                })
                .map(|id| (shown.ts, root, id.clone())),
        );
    }
    unsure.sort_by_key(|(active, ..)| std::cmp::Reverse(*active));
    let next: Vec<_> = unsure
        .into_iter()
        .take(EDITS_AT_ONCE.saturating_sub(out))
        .map(|(_, root, id)| (root.clone(), id))
        .collect();
    next.into_iter()
        .map(|(root, id)| {
            if let Some(known) = threads.get_mut(&root) {
                known.edits_asked.insert(id.clone(), 0);
            }
            Job::Edits(root, id)
        })
        .collect()
}

/// Works out what the list shows for a thread, from the event cache and
/// what the homeserver gave. What is missing is added to `jobs`; until it
/// comes, the thread shows what is known.
async fn refresh(
    room: &Room,
    cache: &RoomEventCache,
    root_id: &EventId,
    known: &mut Known,
    gone: &HashSet<OwnedEventId>,
    jobs: &mut Vec<Job>,
    queued: &QueuedEdits<'_>,
) {
    // The root: the event cache's copy, or the homeserver's.
    let mut root = cache.find_event(root_id).await.ok().flatten();
    let held_root = root.is_some();
    if root.is_none() {
        if known.root.is_none() && !known.fetched {
            known.fetched = true;
            jobs.push(Job::Root(root_id.to_owned()));
        }
        if let Some(event) = known.root.as_mut() {
            readable(room, event).await;
        }
        root = known.root.clone();
    }

    // The latest reply that is not removed, among the replies the stream
    // knows of. Only when all of them were removed are the thread's newest
    // replies asked for.
    let latest = newest_reply(room, cache, root_id, known, gone).await;
    if latest.is_none() && !known.emptied && !known.asking && !known.failed {
        known.asking = true;
        jobs.push(Job::Replies(root_id.to_owned()));
    }
    let Some((ts, latest, latest_encrypted)) = latest else {
        // While the replies are asked for, or asking failed, the thread
        // keeps its row, its latest reply shown as removed.
        match known.shown.as_mut() {
            Some(shown) if known.asking || known.failed => {
                if !matches!(
                    shown.latest.body,
                    dirac_protocol::timeline::EventBody::Redacted { .. }
                ) {
                    shown.latest.body =
                        dirac_protocol::timeline::EventBody::Redacted { reason: None };
                }
            }
            _ => known.shown = None,
        }
        return;
    };
    let latest_id = event_id_of(&latest);
    known.edits_unsure.clear();
    let latest_edits = match &latest_id {
        Some(id) => {
            let in_timeline = cache.holds_in_timeline(id).await.unwrap_or(false);
            edits_for(
                cache,
                &latest,
                id,
                latest_encrypted,
                in_timeline,
                known,
                gone,
            )
            .await
        }
        None => Vec::new(),
    };
    let root_encrypted = root.iter().chain(&known.root).any(came_encrypted);
    let root = root.as_ref().and_then(event_copy).map(|mut json| {
        if let Some(copy) = &known.root {
            take_bundled_edit(&mut json, copy);
        }
        // A removal the stream saw counts also where the copy at hand is
        // older (a root only the homeserver's list gave).
        if gone.contains(root_id) && !removed(&json) {
            as_removed(&json)
        } else {
            json
        }
    });
    let root_edits = match &root {
        Some(json) => {
            let in_timeline = held_root && cache.holds_in_timeline(root_id).await.unwrap_or(false);
            edits_for(
                cache,
                json,
                root_id,
                root_encrypted,
                in_timeline,
                known,
                gone,
            )
            .await
        }
        None => Vec::new(),
    };
    known.edits = latest_edits
        .iter()
        .chain(&root_edits)
        .filter_map(event_id_of)
        .collect();
    known.shown = Some(RoomThread {
        root_id: root_id.to_string(),
        root: root.map(|json| queued.summary(&json, &root_edits)),
        latest: queued.summary(&latest, &latest_edits),
        ts,
        unread: ThreadUnread::default(),
    });
}

/// The threads among the events the event cache holds (those replied to,
/// and roots the homeserver sent with a summary), each with replies found
/// for it: those in memory, and with `stored_chunks`, as many chunks of its
/// store before them, up to a gap.
///
/// Also tells whether `after` was among them: then all that came since is.
async fn held_threads(
    cache: &RoomEventCache,
    stored_chunks: usize,
    after: Option<&EventId>,
) -> (Vec<(OwnedEventId, Option<TimelineEvent>)>, bool) {
    let mut found = Vec::new();
    let mut reached = false;
    let collect = |event: &TimelineEvent| {
        reached |= after.is_some() && event.event_id() == after;
        found.extend(replies_in(event));
        None::<()>
    };
    let _ = if stored_chunks == 0 {
        cache.rfind_map_event_in_memory_by(collect).await
    } else {
        cache
            .rfind_map_event_in_cache_by(stored_chunks, collect)
            .await
    };
    (found, reached)
}

/// The newest event of the room that this device holds.
async fn newest_held(cache: &RoomEventCache) -> Option<OwnedEventId> {
    let id = |event: &TimelineEvent| event.event_id().map(ToOwned::to_owned);
    cache.rfind_map_event_in_memory_by(id).await.ok().flatten()
}

/// Whether the device holds all that came in the room after `event`.
async fn follows_from(cache: &RoomEventCache, event: Option<&EventId>) -> bool {
    let Some(event) = event else {
        return false;
    };
    // Up to the newest gap.
    cache
        .rfind_map_event_in_cache_by(0, |held| (held.event_id() == Some(event)).then_some(()))
        .await
        .is_ok_and(|found| found.is_some())
}

/// The thread an event adds a reply to, if it is a reply, or a root the
/// homeserver bundled its latest reply with.
fn replies_in(event: &TimelineEvent) -> Option<(OwnedEventId, Option<TimelineEvent>)> {
    if let Some(json) = raw_value(event.raw())
        && let Some(root) = thread_of(&json)
    {
        return Some((root, Some(event.clone())));
    }
    if event.thread_summary().is_some_and(|s| s.num_replies > 0)
        && let Some(id) = event.event_id()
    {
        return Some((id.to_owned(), event.bundled_latest_thread_event()));
    }
    None
}

/// Takes in a reply the stream learned of: it stands for its thread if it
/// is newer than the one that does.
fn learn(known: &mut Known, reply: Option<TimelineEvent>) {
    let Some(reply) = reply else {
        return;
    };
    let at = |event: &TimelineEvent| raw_value(event.raw()).map(|json| sent_at(&json));
    let same = |event: &TimelineEvent| event.event_id() == reply.event_id();
    if known
        .seen
        .as_ref()
        .is_none_or(|seen| same(seen) || at(&reply) >= at(seen))
    {
        known.seen = Some(reply);
        known.emptied = false;
        known.failed = false;
    }
}

/// What the stream shows, keyed by root, with what is unread in each
/// thread.
fn shown(
    threads: &BTreeMap<OwnedEventId, Known>,
    unread: &BTreeMap<OwnedEventId, ThreadUnread>,
) -> Vec<(String, RoomThread)> {
    threads
        .iter()
        .filter_map(|(root, known)| {
            let mut thread = known.shown.clone()?;
            thread.unread = unread.get(root).copied().unwrap_or_default();
            Some((thread.root_id.clone(), thread))
        })
        .collect()
}

/// What is unread in each thread of a room: the unread messages of the
/// room's own count that are replies in it, grouped by thread, each group
/// after the room's rules. So a thread never shows a message the room does
/// not count, and the threads together never show more than the room.
async fn thread_unread(active: &Active, room: &Room) -> BTreeMap<OwnedEventId, ThreadUnread> {
    let rules = active.rules();
    let counting = active.book.get(room, &rules).await;
    let mut by_thread: BTreeMap<OwnedEventId, Counts> = BTreeMap::new();
    for entry in counting.entries.iter() {
        if let Some(root) = &entry.root {
            let counts = by_thread.entry(root.clone()).or_default();
            counts.messages = counts.messages.saturating_add(entry.counts.messages);
            counts.notifications = counts
                .notifications
                .saturating_add(entry.counts.notifications);
            counts.mentions = counts.mentions.saturating_add(entry.counts.mentions);
        }
    }
    by_thread
        .into_iter()
        .filter_map(|(root, counts)| {
            let shown = unread::apply(
                &rules,
                room.room_id().as_str(),
                counting.kind,
                counts,
                false,
            );
            (!shown.muted).then_some((
                root,
                ThreadUnread {
                    messages: counts.messages,
                    notifications: shown.notifications,
                    mentions: shown.mentions,
                },
            ))
        })
        .collect()
}

/// Asks the event cache which of `events` were removed, and adds those to
/// `gone`. Gives those that were not, and those it failed to say it of.
async fn look_up(
    cache: &RoomEventCache,
    events: HashSet<OwnedEventId>,
    gone: &mut HashSet<OwnedEventId>,
) -> (HashSet<OwnedEventId>, HashSet<OwnedEventId>) {
    let (mut kept, mut failed) = (HashSet::new(), HashSet::new());
    for id in events {
        match cache.knows_deleted(&id).await {
            Ok(true) => {
                gone.insert(id);
            }
            Ok(false) => {
                kept.insert(id);
            }
            Err(error) => {
                tracing::warn!(%error, "could not look up whether an event was removed");
                failed.insert(id);
            }
        }
    }
    (kept, failed)
}

/// The deletions the room's send queue holds, by transaction.
fn queued_deletions(echoes: Vec<LocalEcho>) -> HashMap<OwnedTransactionId, OwnedEventId> {
    echoes
        .into_iter()
        .filter_map(|echo| match echo.content {
            LocalEchoContent::Redaction { redacts, .. } => Some((echo.transaction_id, redacts)),
            _ => None,
        })
        .collect()
}

/// Follows the room's send queue: `None` once it cannot be followed.
async fn queue_update(
    updates: &mut Option<broadcast::Receiver<RoomSendQueueUpdate>>,
) -> std::result::Result<RoomSendQueueUpdate, RecvError> {
    match updates {
        Some(updates) => updates.recv().await,
        None => std::future::pending().await,
    }
}

impl Active {
    pub(super) async fn threads_stream(&self, params: RoomParams, emitter: &Emitter) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let queued_edits = QueuedEdits(Some(&self.timelines), Some(self.user_id.as_str()));
        let Some((cache, _handles)) = room_event_cache(&room).await else {
            // Nothing is known here: what the UI shows stays.
            emitter.snap_partial(&Vec::<RoomThread>::new());
            return std::future::pending().await;
        };
        // Subscribed before anything is read, so that nothing falls between.
        let (_, mut updates) = cache
            .subscribe()
            .await
            .map_err(|e| BackendError::internal(format!("following the room's events: {e}")))?;
        let room_id = room.room_id().to_owned();
        let touches = self.touches().filter_map(move |touch| {
            let mine = match touch {
                Touch::Room(id) => id == room_id,
                Touch::All => true,
            };
            async move { mine.then_some(()) }
        });
        futures_util::pin_mut!(touches);

        // Where an earlier stream of the room left off, kept again when
        // this one ends.
        let mut ignore_changes = self.client.subscribe_to_ignore_user_list_changes();
        // The last gap a sync left in the room when the list was asked for.
        let last_gap = async || match self.client.event_cache() {
            Some(event_cache) => event_cache.last_gap(room.room_id()).await.ok().flatten(),
            None => None,
        };
        let now = Listed {
            gap: last_gap().await,
            ignored: ignore_changes.next_now(),
        };
        let room_id = room.room_id().to_owned();
        let _registered = self.kept_threads.after_closed(&room_id, emitter).await;
        let mut kept = self.kept_threads.take(&room_id);
        let newest = newest_held(&cache).await;
        let (held, missed_nothing) =
            held_threads(&cache, STORED_CHUNKS, kept.newest.as_deref()).await;
        // Replies known to be removed, also where the copy at hand is older:
        // those kept, of what was removed while no stream looked.
        let mut gone: HashSet<OwnedEventId> = HashSet::new();
        let mut unsure = Unsure::default();
        unsure.wait(look_up(&cache, kept.events(), &mut gone).await.1);
        // The first page of the list, unless the stream before read it and
        // nothing says that there is more to learn from it.
        let (listing, first_page) = match kept.listed {
            Some((listing, listed)) if listed == now && missed_nothing => (listing, None),
            _ => {
                doubt_edits(&mut kept.threads);
                let mut listing = Listing::new(!kept.threads.is_empty());
                listing.since = newest.clone();
                let first = listing.start();
                (listing, Some(first))
            }
        };
        let mut keeping = Keeping {
            kept: &self.kept_threads,
            threads: kept.threads,
            room_id,
            listing,
            listed: now,
            newest,
        };
        let Keeping {
            threads,
            listing,
            listed,
            newest,
            ..
        } = &mut keeping;
        // Deletions waiting in the send queue: what they delete reads as
        // removed until they are canceled.
        let (mut queued, mut queue_updates) = match room.send_queue().subscribe().await {
            Ok((echoes, updates)) => (queued_deletions(echoes), Some(updates)),
            Err(error) => {
                tracing::warn!(%error, "could not follow the room's send queue");
                (HashMap::new(), None)
            }
        };
        let hidden = |gone: &HashSet<OwnedEventId>, queued: &HashMap<_, OwnedEventId>| {
            let mut hidden = gone.clone();
            hidden.extend(queued.values().cloned());
            hidden
        };
        let mut queued_changed = self.timelines.queued_changed.subscribe();
        // What is asked of the homeserver, beside the stream: each in a task
        // of its own, since the stream waits for the event cache meanwhile.
        let mut asked = FuturesUnordered::new();
        let mut jobs: Vec<Job> = first_page.into_iter().map(Job::List).collect();
        let mut more = self.thread_listings.listen(room.room_id().to_owned());
        // How many of those are for edits. Nothing waits for them: a thread
        // shows what is known until they come.
        let mut asking_edits = 0;
        let mut list_late = false;
        let mut late = std::pin::pin!(sleep(LIST_WAIT));
        // What failed, to be asked again.
        let mut again = Again::default();
        for (root, reply) in held {
            learn(threads.entry(root).or_default(), reply);
        }
        let mut removed_now = hidden(&gone, &queued);
        let mut left_out = unsure.left_out(&removed_now);
        for (root_id, known) in threads.iter_mut() {
            if unsure.holds(root_id, known, &removed_now) {
                continue;
            }
            refresh(
                &room,
                &cache,
                root_id,
                known,
                &left_out,
                &mut jobs,
                &queued_edits,
            )
            .await;
        }
        // What is unread, thread by thread, from the room's own count:
        // looked at again whenever the room's count may have changed.
        let unread_now = async || thread_unread(self, &room).await;
        let mut unread = unread_now().await;
        let mut differ = KeyedDiffer::new();
        let first = shown(threads, &unread);
        differ.reset(first.clone());
        let first: Vec<_> = first.into_iter().map(|(_, t)| t).collect();
        // Whether the complete snapshot went out.
        let mut complete = listing.has_all() && jobs.is_empty() && unsure.events.is_empty();
        if complete {
            emitter.snap(&first);
        } else {
            emitter.snap_partial(&first);
        }

        loop {
            // The list may tell of the edits: they are asked for after it.
            if !listing.awaits_first() || again.has_list() || list_late {
                let bundles = *self.kept_threads.bundles.lock().unwrap();
                let edits = edits_to_ask(threads, bundles);
                asking_edits += edits.len();
                jobs.extend(edits);
            }
            for job in jobs.drain(..) {
                asked.push(in_own_task(fetch(
                    room.clone(),
                    unsure.left_out(&hidden(&gone, &queued)),
                    job,
                    0,
                )));
            }
            let mut changes = Changes::default();
            let mut first_page = false;
            // What the events change; a touch of the room (a sync, keys)
            // has the threads whose events this device could not read
            // looked at again, and what did not reach the homeserver asked
            // again.
            tokio::select! {
                update = updates.recv() => {
                    if !changes.take(update, threads) {
                        return Ok(());
                    }
                }
                touch = touches.next() => {
                    let touch: Option<()> = touch;
                    if touch.is_none() {
                        return Ok(());
                    }
                    changes.dirty.extend(unreadable(threads));
                    again.touched();
                    changes.counts = true;
                    changes.synced = true;
                }
                () = unsure.due() => {
                    let events = std::mem::take(&mut unsure.events);
                    let (kept, failed) = look_up(&cache, events.clone(), &mut gone).await;
                    for (root, known) in threads.iter_mut() {
                        let of = known.events(root);
                        // A thread found without replies while one was left
                        // out may have it after all.
                        let emptied = known.emptied && !kept.is_empty();
                        if emptied {
                            known.emptied = false;
                        }
                        let looked_up = |id| events.contains(id) && !failed.contains(id);
                        if emptied || of.iter().any(looked_up) {
                            changes.dirty.insert(root.clone());
                        }
                    }
                    unsure.wait(failed);
                }
                () = &mut late, if !list_late => list_late = true,
                Some(wanted) = more.recv() => {
                    again.hurry_list();
                    jobs.extend(listing.more(wanted).map(Job::List));
                }
                due = again.due() => {
                    for (job, times) in due {
                        if let Job::Replies(id) = &job
                            && let Some(known) = threads.get_mut(id)
                        {
                            known.asking = true;
                            known.failed = false;
                        }
                        asking_edits += usize::from(matches!(job, Job::Edits(..)));
                        asked.push(in_own_task(fetch(
                            room.clone(),
                            unsure.left_out(&hidden(&gone, &queued)),
                            job,
                            times,
                        )));
                    }
                }
                Some(fetched) = asked.next(), if !asked.is_empty() => {
                    match fetched {
                        Ok(Fetched::List(page, next)) => {
                            first_page = !listing.started();
                            let both = replies::bundles_edits(&room).await;
                            {
                                let mut bundles = self.kept_threads.bundles.lock().unwrap();
                                bundles.see(&page);
                                bundles.roots |= both;
                                bundles.replies |= both;
                            }
                            let next = take_page(listing, page, next, threads, &mut changes);
                            jobs.extend(next.map(Job::List));
                        }
                        Ok(fetched) => {
                            asking_edits -= usize::from(matches!(fetched, Fetched::Edits(..)));
                            take_fetched(fetched, threads, &mut changes);
                        }
                        Err(failed) => {
                            let retried = again.take(&failed);
                            if let Job::Edits(root, id) = &failed.job {
                                asking_edits -= 1;
                                if let Some(known) = threads.get_mut(root) {
                                    if retried {
                                        known.edits_asked.insert(id.clone(), failed.times);
                                    } else {
                                        known.edits_asked.remove(id);
                                        known.edits_told.insert(id.clone());
                                    }
                                }
                            }
                            let list = matches!(failed.job, Job::List(_));
                            tracing::warn!(
                                room = %room.room_id(), job = ?failed.job,
                                error = %failed.error, retried,
                                "could not ask for a room's threads"
                            );
                            if let Job::Replies(id) = failed.job
                                && let Some(known) = threads.get_mut(&id)
                            {
                                known.asking = false;
                                known.failed = true;
                                changes.dirty.insert(id);
                            }
                            // For the moment only: who asked for more waits.
                            let refused =
                                !matches!(replies::failure(&failed.error), Outcome::Retry { .. });
                            if list && refused {
                                let refused: Result<()> =
                                    Err(*failed.error).context("listing the room's threads");
                                if let Err(error) = refused {
                                    listing.refused(&error);
                                }
                            }
                        }
                    }
                }
                // An edit of the account's own message reads in the list at
                // once, as in its timeline, until the homeserver's copy of
                // it or a newer one is known.
                changed = queued_changed.recv() => match changed {
                    Ok(event_id) => {
                        if let Ok(event_id) = EventId::parse(&event_id) {
                            changes.dirty.extend(owner(threads, &event_id));
                        }
                    }
                    Err(RecvError::Lagged(_)) => changes.dirty.extend(threads.keys().cloned()),
                    // Only with the account, which ends the stream.
                    Err(RecvError::Closed) => return Ok(()),
                },
                // A homeserver can leave out what ignored users wrote: a
                // thread with nothing else had no reply to show until now.
                Some(ignored) = ignore_changes.next() => {
                    listed.ignored = ignored;
                    for known in threads.values_mut() {
                        known.emptied = false;
                    }
                    changes.dirty.extend(threads.keys().cloned());
                    jobs.extend(listing.start_again().map(Job::List));
                }
                update = queue_update(&mut queue_updates) => match update {
                    Ok(RoomSendQueueUpdate::NewLocalEvent(LocalEcho {
                        transaction_id,
                        content: LocalEchoContent::Redaction { redacts, .. },
                    })) => {
                        changes.dirty.extend(owner(threads, &redacts));
                        queued.insert(transaction_id, redacts);
                    }

                    // What a canceled deletion hid is no longer shown
                    // anywhere the list could name it: every thread is
                    // looked at again.
                    Ok(RoomSendQueueUpdate::CancelledLocalEvent { transaction_id }) => {
                        if queued.remove(&transaction_id).is_some() {
                            changes.dirty.extend(threads.keys().cloned());
                        }
                    }
                    // Sent: removed for good, also before the sync says so.
                    Ok(RoomSendQueueUpdate::SentEvent { transaction_id, .. }) => {
                        if let Some(id) = queued.remove(&transaction_id) {
                            gone.insert(id);
                        }
                    }
                    Ok(_) => {}
                    Err(RecvError::Lagged(_)) => {
                        if let Ok((echoes, updates)) = room.send_queue().subscribe().await {
                            queued = queued_deletions(echoes);
                            queue_updates = Some(updates);
                        }
                        changes.dirty.extend(threads.keys().cloned());
                    }
                    Err(RecvError::Closed) => queue_updates = None,
                },
            }
            // Changes come in bursts; one look covers a burst.
            while let Some(update) = futures_util::FutureExt::now_or_never(updates.recv()) {
                if !changes.take(update, threads) {
                    return Ok(());
                }
            }
            // Read before the gap: an event that came with it is not taken for
            // one held before.
            if let Some(id) = newest_held(&cache).await {
                *newest = Some(id);
            }
            // A sync that skipped part of the room tells nothing of the
            // threads answered there. The one that opens a room often skips
            // only what the list tells, being newer: asked for while the
            // device held an event that this sync brought again.
            if changes.synced {
                let now = last_gap().await;
                if now != listed.gap {
                    listed.gap = now;
                    if !follows_from(&cache, listing.since.as_deref()).await {
                        listing.since = newest.clone();
                        doubt_edits(threads);
                        again.leave_edits();
                        late.set(sleep(LIST_WAIT));
                        list_late = false;
                        jobs.extend(listing.start_again().map(Job::List));
                    }
                }
            }
            // Who asked for more hears of it once the threads are out.
            let (roots, waiting, end) = listing.answer();
            take_roots(roots, threads, &mut changes);
            let mut answers = Answers(waiting, end);
            let Changes {
                mut dirty,
                all,
                removed,
                counts,
                replies,
                pointed,
                synced: _,
            } = changes;
            gone.extend(removed);
            if all {
                dirty.extend(threads.keys().cloned());
                for (root, reply) in held_threads(&cache, 0, None).await.0 {
                    learn(threads.entry(root.clone()).or_default(), reply);
                    dirty.insert(root);
                }
            }
            for (root, reply) in replies {
                learn(threads.entry(root).or_default(), Some(reply));
            }
            for (root, latest) in pointed {
                threads.entry(root).or_default().pointed = latest;
            }
            // Everything is known once the stream has the whole list and
            // nothing more is asked: the UI is told the list is complete.
            let sure = unsure.events.is_empty();
            let settles = !complete
                && sure
                && listing.has_all()
                && jobs.is_empty()
                && asked.len() == asking_edits;
            if dirty.is_empty() && !counts && !settles {
                continue;
            }
            let dirty_was_empty = dirty.is_empty();
            removed_now = hidden(&gone, &queued);
            left_out = unsure.left_out(&removed_now);
            dirty.extend(unread.keys().filter(|id| listing.holds(id)).cloned());
            for root_id in dirty {
                let known = threads.entry(root_id.clone()).or_default();
                // Read ahead in the homeserver's list, and to be listed now.
                if let Some(root) = listing.remove(&root_id) {
                    take_root(known, root);
                }
                if unsure.holds(&root_id, known, &removed_now) {
                    continue;
                }
                refresh(
                    &room,
                    &cache,
                    &root_id,
                    known,
                    &left_out,
                    &mut jobs,
                    &queued_edits,
                )
                .await;
            }
            // A reply that came, went or became readable can change what is
            // unread before the room is touched.
            if counts || !dirty_was_empty {
                unread = unread_now().await;
            }
            let now = shown(threads, &unread);
            // What refreshing asked for has to come first.
            if !complete
                && sure
                && listing.has_all()
                && jobs.is_empty()
                && asked.len() == asking_edits
            {
                complete = true;
                differ.reset(now.clone());
                emitter.snap(&now.into_iter().map(|(_, t)| t).collect::<Vec<_>>());
                continue;
            }
            let ops = differ.update(now);
            if !ops.is_empty() {
                emitter.diff(&ops);
            }
            // Who asked for more until now had not seen the first page: it
            // answers them, and the next one is for who asks after it.
            while first_page && let Ok(wanted) = more.try_recv() {
                answers.0.push(wanted);
            }
            drop(answers);
        }
    }

    /// Has the room's `threads` stream list more threads, and gives whether
    /// there are no more: see `threads.more`.
    pub(super) async fn more_threads(&self, params: RoomParams) -> Result<ThreadsListed> {
        let room = self.room(&params.room_id)?;
        // The stream may be about to run (it opens again after a reconnect).
        let mut answers = self.thread_listings.more(room.room_id());
        let started = Instant::now();
        while answers.is_empty() && started.elapsed() < STREAM_WAIT {
            sleep(Duration::from_millis(100)).await;
            answers = self.thread_listings.more(room.room_id());
        }
        let mut reached_end = None;
        for mut answer in answers {
            // The homeserver may be out of reach for a while: the wait goes on,
            // and stirs now and then, as `Beat` wants of a command at work.
            let end = loop {
                tokio::select! {
                    end = &mut answer => break end,
                    () = sleep(STIR_EVERY) => {}
                }
            };
            // A stream that ended has nothing to say.
            if let Ok(end) = end {
                reached_end = Some(end? && reached_end.unwrap_or(true));
            }
        }
        let reached_end = reached_end
            .ok_or_else(|| BackendError::not_found("the room's threads are not listed"))?;
        Ok(ThreadsListed { reached_end })
    }
}

/// How long `threads.more` waits for the room's stream to run.
const STREAM_WAIT: Duration = Duration::from_secs(10);

/// How long at most `threads.more` waits without stirring.
const STIR_EVERY: Duration = Duration::from_secs(20);

/// Tells who asked for more threads, once dropped: at the end of the stream's
/// turn, whichever way it ends, after the threads went out.
struct Answers(Vec<More>, bool);

impl Drop for Answers {
    fn drop(&mut self) {
        for waiting in self.0.drain(..) {
            let _ = waiting.send(Ok(self.1));
        }
    }
}

/// When a thread last had a reply, as far as the stream knows.
fn active_at(known: &Known) -> Option<u64> {
    [&known.latest, &known.seen]
        .into_iter()
        .flatten()
        .filter_map(|event| raw_value(event.raw()).map(|json| sent_at(&json)))
        .chain(known.shown.as_ref().map(|shown| shown.ts))
        .max()
}

/// Takes in a root as the homeserver's list gave it, with its latest reply.
fn take_root(known: &mut Known, root: TimelineEvent) {
    let at = |event: &TimelineEvent| raw_value(event.raw()).map(|json| sent_at(&json));
    known.listed = Some(
        root.bundled_latest_thread_event()
            .and_then(|latest| latest.event_id().map(ToOwned::to_owned)),
    );
    // What an earlier stream of the room kept may be older than the
    // homeserver's list.
    if let Some(latest) = root.bundled_latest_thread_event()
        && replaces(known.latest.as_ref(), &latest)
        && known
            .latest
            .as_ref()
            .is_none_or(|kept| at(&latest) >= at(kept))
    {
        known.latest = Some(latest);
    }
    if replaces(known.root.as_ref(), &root) {
        known.root = Some(root);
    }
}

/// Takes in the roots the stream is to list now.
fn take_roots(
    roots: Vec<TimelineEvent>,
    threads: &mut BTreeMap<OwnedEventId, Known>,
    changes: &mut Changes,
) {
    for root in roots {
        if let Some(id) = root.event_id().map(ToOwned::to_owned) {
            take_root(threads.entry(id.clone()).or_default(), root);
            changes.dirty.insert(id);
        }
    }
}

/// Takes in a page of the homeserver's list. Gives the page to ask for next.
fn take_page(
    listing: &mut Listing,
    page: Vec<TimelineEvent>,
    next: Option<String>,
    threads: &mut BTreeMap<OwnedEventId, Known>,
    changes: &mut Changes,
) -> Option<PageOf> {
    let active = threads
        .iter()
        .map(|(id, known)| (id.clone(), active_at(known)))
        .collect();
    let outdated = listing.outdated();
    let (roots, next) = listing.take(page, next, &active);
    let ids: Vec<_> = roots
        .iter()
        .filter_map(|root| root.event_id().map(ToOwned::to_owned))
        .collect();
    take_roots(roots, threads, changes);
    if outdated {
        // Shown, but no proof that there is no edit: see [`doubt_edits`].
        for id in ids {
            threads.entry(id).or_default().listed = None;
        }
    }
    next
}

/// Whether a copy of an event, newer than the one kept, takes its place: not
/// where only the one kept can be read.
fn replaces(kept: Option<&TimelineEvent>, copy: &TimelineEvent) -> bool {
    kept.is_none_or(|kept| {
        kept.event_id() != copy.event_id() || kept.kind.is_utd() || !copy.kind.is_utd()
    })
}

/// Takes in what the homeserver answered.
fn take_fetched(
    fetched: Fetched,
    threads: &mut BTreeMap<OwnedEventId, Known>,
    changes: &mut Changes,
) {
    let at = |event: &TimelineEvent| raw_value(event.raw()).map(|json| sent_at(&json));
    match fetched {
        Fetched::List(roots, _) => take_roots(roots, threads, changes),
        Fetched::Root(id, root) => {
            if let Some(known) = threads.get_mut(&id) {
                if known.root.is_none() {
                    known.root = Some(root);
                }
                changes.dirty.insert(id);
            }
        }
        Fetched::Replies(id, replies, whole) => {
            if let Some(known) = threads.get_mut(&id) {
                known.asking = false;
                known.latest = replies.into_iter().max_by_key(at);
                known.emptied = known.latest.is_none() && whole;
                known.failed = known.latest.is_none() && !whole;
                changes.dirty.insert(id);
            }
        }
        Fetched::Edits(root, id, edits) => {
            if let Some(known) = threads.get_mut(&root) {
                // An answer from before a gap does not tell what came in it.
                if known.edits_asked.remove(&id).is_some() {
                    known.edits_told.insert(id);
                }
                if !edits.is_empty() {
                    known.edits_fetched.extend(edits);
                    changes.dirty.insert(root);
                }
            }
        }
    }
}

/// What a burst of the event cache's updates changes.
#[derive(Default)]
struct Changes {
    /// The threads to look at again.
    dirty: BTreeSet<OwnedEventId>,
    /// Updates were missed: every thread is looked at again.
    all: bool,
    /// Events that were removed.
    removed: Vec<OwnedEventId>,
    /// What is unread may have changed.
    counts: bool,
    /// Replies that came, by thread.
    replies: Vec<(OwnedEventId, TimelineEvent)>,
    /// The event cache's summaries of threads: their latest reply.
    pointed: Vec<(OwnedEventId, Option<OwnedEventId>)>,
    /// A sync may have come.
    synced: bool,
}

impl Changes {
    /// Takes one update in; false when the event cache has closed.
    fn take(
        &mut self,
        update: std::result::Result<RoomEventCacheUpdate, RecvError>,
        threads: &BTreeMap<OwnedEventId, Known>,
    ) -> bool {
        self.synced = true;
        match update {
            Ok(RoomEventCacheUpdate::UpdateTimelineEvents(diffs)) => {
                for event in diffs.diffs.into_iter().flat_map(events_of) {
                    self.event(&event, threads);
                }
                true
            }
            Ok(RoomEventCacheUpdate::UpdateThreadSummary {
                thread_root,
                thread_summary,
            }) => {
                self.pointed
                    .push((thread_root.clone(), thread_summary.latest_reply));
                self.dirty.insert(thread_root);
                true
            }
            Ok(_) => true,
            Err(RecvError::Lagged(_)) => {
                self.all = true;
                true
            }
            Err(RecvError::Closed) => false,
        }
    }

    fn event(&mut self, event: &TimelineEvent, threads: &BTreeMap<OwnedEventId, Known>) {
        let Some(json) = raw_value(event.raw()) else {
            return;
        };
        if let Some((root, reply)) = replies_in(event) {
            self.dirty.insert(root.clone());
            if let Some(reply) = reply {
                self.replies.push((root, reply));
            }
        }
        let target = redacts(&json);
        if let Some(target) = &target {
            self.removed.push(target.clone());
        }
        // The event itself (decrypted or removed since), what it edits and
        // what it removes, when that is a root or a latest reply.
        let touched = event
            .event_id()
            .map(ToOwned::to_owned)
            .into_iter()
            .chain(relation(&json).map(|r| r.event_id))
            .chain(target);
        for id in touched {
            self.dirty.extend(owner(threads, &id));
        }
    }
}

/// The events a change to the event cache's list brings or replaces.
fn events_of(diff: VectorDiff<TimelineEvent>) -> Vec<TimelineEvent> {
    match diff {
        VectorDiff::Append { values } | VectorDiff::Reset { values } => {
            values.into_iter().collect()
        }
        VectorDiff::PushBack { value }
        | VectorDiff::PushFront { value }
        | VectorDiff::Insert { value, .. }
        | VectorDiff::Set { value, .. } => vec![value],
        VectorDiff::Clear
        | VectorDiff::PopBack
        | VectorDiff::PopFront
        | VectorDiff::Remove { .. }
        | VectorDiff::Truncate { .. } => Vec::new(),
    }
}

/// The thread whose root, shown latest reply or one of their edits is this
/// event.
fn owner(threads: &BTreeMap<OwnedEventId, Known>, id: &EventId) -> Option<OwnedEventId> {
    threads.iter().find_map(|(root, known)| {
        let latest = known
            .shown
            .as_ref()
            .and_then(|shown| shown.latest.event_id.as_deref());
        (root.as_str() == id.as_str()
            || latest == Some(id.as_str())
            || known.edits.iter().any(|edit| edit == id))
        .then(|| root.clone())
    })
}

/// The threads whose root or latest reply this device could not read.
fn unreadable(threads: &BTreeMap<OwnedEventId, Known>) -> Vec<OwnedEventId> {
    threads
        .iter()
        .filter(|(_, known)| {
            known.shown.as_ref().is_some_and(|shown| {
                std::iter::once(&shown.latest)
                    .chain(shown.root.as_ref())
                    .any(|event| {
                        matches!(event.body, dirac_protocol::timeline::EventBody::Utd { .. })
                    })
            }) || known.root.as_ref().is_some_and(|root| root.kind.is_utd())
        })
        .map(|(root, _)| root.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, HashSet};

    use matrix_sdk::{
        config::SyncSettings,
        ruma::{EventId, room_id},
        test_utils::mocks::MatrixMockServer,
    };
    use serde_json::{Value, json};

    use super::{Known, edits_for, summary};

    fn message(id: &str, ts: u64, content: Value) -> Value {
        json!({
            "type": "m.room.message", "event_id": id,
            "sender": "@writer:example.org", "origin_server_ts": ts, "content": content,
        })
    }

    fn redaction(id: &str, ts: u64, target: &str) -> Value {
        json!({
            "type": "m.room.redaction", "event_id": id,
            "sender": "@writer:example.org", "origin_server_ts": ts,
            "redacts": target, "content": { "redacts": target },
        })
    }

    /// A reply's bundled edit is as old as the copy it came with: once the
    /// device holds the edit as removed, reopening the list (which starts
    /// with no removal seen) shows the reply as it was before the edit.
    #[tokio::test]
    async fn a_bundled_edit_the_device_holds_as_removed_is_not_shown() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room_id = room_id!("!room:example.org");
        let room = crate::account::fake::sync_joined_room(&server, &client, room_id).await;
        for (batch, removed_first) in [("after", false), ("before", true)] {
            let (reply_id, edit_id) = (format!("$reply-{batch}"), format!("$edit-{batch}"));
            let reply = message(
                &reply_id,
                2,
                json!({
                    "msgtype": "m.text", "body": "the answer as sent",
                    "m.relates_to": { "rel_type": "m.thread", "event_id": "$root" },
                }),
            );
            let edit = message(
                &edit_id,
                3,
                json!({
                    "msgtype": "m.text", "body": "* the answer, edited",
                    "m.new_content": { "msgtype": "m.text", "body": "the answer, edited" },
                    "m.relates_to": { "rel_type": "m.replace", "event_id": reply_id },
                }),
            );
            let removal = redaction(&format!("$redaction-{batch}"), 4, &edit_id);
            // The deletion of the edit arrives after the edit, or before the
            // device sees the edit, which the homeserver then gives removed.
            let events = if removed_first {
                let mut removed = message(&edit_id, 3, json!({}));
                removed["unsigned"]["redacted_because"] = removal.clone();
                json!([reply, removal, removed])
            } else {
                json!([reply, edit, removal])
            };
            server
                .mock_sync()
                .ok_json(json!({
                    "next_batch": batch,
                    "rooms": { "join": { room_id: { "timeline": { "events": events } } } }
                }))
                .mock_once()
                .mount()
                .await;
            client.sync_once(SyncSettings::default()).await.unwrap();
            let (cache, _handles) = crate::util::room_event_cache(&room).await.unwrap();
            let held = cache
                .find_event(&EventId::parse(&edit_id).unwrap())
                .await
                .unwrap()
                .expect("the device holds the edit");
            assert!(
                crate::util::raw_value(held.raw()).is_some_and(|json| super::removed(&json)),
                "{batch}: the device holds the edit as removed"
            );

            // The reply as an older copy gave it, with its edit bundled.
            let mut stale = reply.clone();
            stale["unsigned"]["m.relations"]["m.replace"] = edit.clone();
            let edits = edits_for(
                &cache,
                &stale,
                &EventId::parse(&reply_id).unwrap(),
                false,
                true,
                &mut Known::default(),
                &HashSet::new(),
            )
            .await;
            let shown = summary(&stale, &edits);
            assert!(
                matches!(
                    &shown.body,
                    dirac_protocol::timeline::EventBody::Message { content, .. }
                        if content["body"] == "the answer as sent"
                ),
                "{batch}: the removed edit is not shown: {:?}",
                shown.body
            );
        }

        // An edit the device never held, kept only inside a copy of the reply
        // from before (a cache an earlier version wrote), whose deletion the
        // sync brings: the deletion is kept without a copy, and the bundled
        // edit is not shown.
        let reply = message(
            "$reply-never",
            5,
            json!({
                "msgtype": "m.text", "body": "the answer as sent",
                "m.relates_to": { "rel_type": "m.thread", "event_id": "$root" },
            }),
        );
        let mut stale = reply.clone();
        stale["unsigned"]["m.relations"]["m.replace"] = message(
            "$edit-never",
            6,
            json!({
                "msgtype": "m.text", "body": "* the answer, edited",
                "m.new_content": { "msgtype": "m.text", "body": "the answer, edited" },
                "m.relates_to": { "rel_type": "m.replace", "event_id": "$reply-never" },
            }),
        );
        server
            .mock_sync()
            .ok_json(json!({
                "next_batch": "never",
                "rooms": { "join": { room_id: { "timeline": { "events": [
                    reply, redaction("$redaction-never", 7, "$edit-never"),
                ] } } } }
            }))
            .mock_once()
            .mount()
            .await;
        client.sync_once(SyncSettings::default()).await.unwrap();
        let (cache, _handles) = crate::util::room_event_cache(&room).await.unwrap();
        assert!(
            cache
                .find_event(&EventId::parse("$edit-never").unwrap())
                .await
                .unwrap()
                .is_none(),
            "the device never held the edit"
        );
        let edits = edits_for(
            &cache,
            &stale,
            &EventId::parse("$reply-never").unwrap(),
            false,
            true,
            &mut Known::default(),
            &HashSet::new(),
        )
        .await;
        let shown = summary(&stale, &edits);
        assert!(
            matches!(
                &shown.body,
                dirac_protocol::timeline::EventBody::Message { content, .. }
                    if content["body"] == "the answer as sent"
            ),
            "never held: the removed edit is not shown: {:?}",
            shown.body
        );
    }

    /// A deletion learned elsewhere than the sync replaces copies in every
    /// cache, a thread's made a moment ago too: that thread's first chunk
    /// stays written, so the replies that come next are kept in its store
    /// (the store's chunks hold their events by a foreign key).
    #[tokio::test]
    async fn a_deletion_learned_elsewhere_keeps_a_new_threads_chunk() {
        use matrix_sdk::ruma::{OwnedEventId, event_id};
        use matrix_sdk_base::{
            event_cache::store::EventCacheStoreLockState,
            linked_chunk::{ChunkContent, LinkedChunkId},
        };

        let dir = std::env::temp_dir().join(format!(
            "dirac-thread-chunk-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let server = MatrixMockServer::new().await;
        let store = dir.clone();
        let client = server
            .client_builder()
            .on_builder(move |builder| builder.sqlite_store(store, None))
            .build()
            .await;
        let room_id = room_id!("!room:example.org");
        let sync = async |batch: &str, events: Value| {
            server
                .mock_sync()
                .ok_json(json!({
                    "next_batch": batch,
                    "rooms": { "join": { room_id: { "timeline": { "events": events } } } }
                }))
                .mock_once()
                .mount()
                .await;
            client.sync_once(SyncSettings::default()).await.unwrap();
        };
        sync(
            "first",
            json!([
                message(
                    "$root",
                    1,
                    json!({ "msgtype": "m.text", "body": "a question" })
                ),
                message(
                    "$gone",
                    2,
                    json!({ "msgtype": "m.text", "body": "deleted elsewhere" })
                ),
            ]),
        )
        .await;
        let cache = client.event_cache().unwrap();
        let root = EventId::parse("$root").unwrap();
        let (_thread, _handles) = cache.thread(room_id, &root).await.unwrap();
        cache
            .apply_known_redactions(room_id, &[OwnedEventId::try_from("$gone").unwrap()])
            .await
            .unwrap();
        sync(
            "reply",
            json!([message(
                "$reply",
                3,
                json!({
                    "msgtype": "m.text", "body": "an answer",
                    "m.relates_to": { "rel_type": "m.thread", "event_id": "$root" },
                }),
            )]),
        )
        .await;

        let Ok(EventCacheStoreLockState::Clean(store) | EventCacheStoreLockState::Dirty(store)) =
            client.event_cache_store().lock().await
        else {
            panic!("the event cache store");
        };
        let chunks = store
            .load_all_chunks(LinkedChunkId::Thread(room_id, &root))
            .await
            .unwrap();
        let stored = chunks.iter().any(|chunk| {
            matches!(&chunk.content, ChunkContent::Items(events)
                if events.iter().any(|event| event.event_id() == Some(event_id!("$reply"))))
        });
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
        assert!(stored, "the reply was not kept in the new thread's store");
    }

    /// A homeserver and a client whose sync brought the root `$root`, its reply
    /// `$bundled` in the root's summary alone, and the later reply `$synced`.
    async fn thread_in_a_summary() -> (MatrixMockServer, matrix_sdk::Client) {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room_id = room_id!("!room:example.org");
        crate::account::fake::sync_joined_room(&server, &client, room_id).await;
        let reply = |id: &str, ts: u64| {
            message(
                id,
                ts,
                json!({
                    "msgtype": "m.text", "body": "an answer",
                    "m.relates_to": { "rel_type": "m.thread", "event_id": "$root" },
                }),
            )
        };
        let mut root = message(
            "$root",
            1,
            json!({ "msgtype": "m.text", "body": "a question" }),
        );
        root["unsigned"]["m.relations"]["m.thread"] = json!({
            "latest_event": reply("$bundled", 2), "count": 1, "current_user_participated": false,
        });
        server
            .mock_sync()
            .ok_json(json!({
                "next_batch": "roots",
                "rooms": { "join": { room_id: { "timeline": { "events": [
                    root, reply("$synced", 3),
                ] } } } }
            }))
            .mock_once()
            .mount()
            .await;
        client.sync_once(SyncSettings::default()).await.unwrap();
        (server, client)
    }

    /// A reply the device holds only as a root's bundled latest reply came
    /// without the edits made before it (some homeservers bundle none): the
    /// list asks the homeserver for them, once. A reply held in the room's
    /// timeline came with what followed it, and nothing is asked.
    #[tokio::test]
    async fn a_reply_held_only_from_a_roots_summary_has_its_edits_asked_for() {
        use matrix_sdk::deserialized_responses::TimelineEvent;

        let (_server, client) = thread_in_a_summary().await;
        let room = client.get_room(room_id!("!room:example.org")).unwrap();
        let (cache, _handles) = crate::util::room_event_cache(&room).await.unwrap();
        let root_id = EventId::parse("$root").unwrap();

        for (id, asked) in [("$bundled", true), ("$synced", false)] {
            let id = EventId::parse(id).unwrap();
            let held = cache
                .find_event(&id)
                .await
                .unwrap()
                .expect("the reply is held");
            let mut known = Known {
                latest: Some(TimelineEvent::from_plaintext(held.raw().clone())),
                emptied: true,
                ..Known::default()
            };
            let mut jobs = Vec::new();
            super::refresh(
                &room,
                &cache,
                &root_id,
                &mut known,
                &HashSet::new(),
                &mut jobs,
                &super::QueuedEdits(None, None),
            )
            .await;
            let mut threads = BTreeMap::from([(root_id.clone(), known)]);
            let mut ask = || {
                let jobs = super::edits_to_ask(&mut threads, super::Bundles::default());
                jobs.iter().any(
                    |job| matches!(job, super::Job::Edits(root, event) if *root == root_id && *event == id),
                )
            };
            assert_eq!(ask(), asked, "{id}: the edits asked for");
            assert!(!ask(), "{id}: once");
        }
    }

    /// The homeserver's edit of the latest reply stays known while a newer reply
    /// shows: when that one is removed, the first reads as edited again, and its
    /// edits are not asked for twice.
    #[tokio::test]
    async fn a_reply_that_shows_again_reads_as_its_edit() {
        use matrix_sdk::{deserialized_responses::TimelineEvent, ruma::serde::Raw};

        use super::{Bundles, Changes, Fetched, QueuedEdits, edits_to_ask, refresh, take_fetched};

        let (_server, client) = thread_in_a_summary().await;
        let room = client.get_room(room_id!("!room:example.org")).unwrap();
        let (cache, _handles) = crate::util::room_event_cache(&room).await.unwrap();
        let id = |id: &str| EventId::parse(id).unwrap();
        let (root_id, first, second) = (id("$root"), id("$bundled"), id("$synced"));
        let held = async |id| {
            let held = cache.find_event(id).await.unwrap().expect("held");
            TimelineEvent::from_plaintext(held.raw().clone())
        };
        let edit = message(
            "$edit",
            4,
            json!({
                "msgtype": "m.text", "body": "* edited",
                "m.new_content": { "msgtype": "m.text", "body": "edited" },
                "m.relates_to": { "rel_type": "m.replace", "event_id": first },
            }),
        );

        let known = Known {
            latest: Some(held(&first).await),
            ..Known::default()
        };
        let mut threads = BTreeMap::from([(root_id.clone(), known)]);
        for (step, removed, expected) in [
            ("the latest", None, "an answer"),
            ("its edit came", None, "edited"),
            ("a newer reply", None, "an answer"),
            ("that one removed", Some(&second), "edited"),
        ] {
            match step {
                "its edit came" => {
                    let asked = edits_to_ask(&mut threads, Bundles::default());
                    assert_eq!(asked.len(), 1, "{asked:?}");
                    let edits = vec![TimelineEvent::from_plaintext(
                        Raw::new(&edit).unwrap().cast_unchecked(),
                    )];
                    let answer = Fetched::Edits(root_id.clone(), first.clone(), edits);
                    take_fetched(answer, &mut threads, &mut Changes::default());
                }
                "a newer reply" => {
                    threads.get_mut(&root_id).unwrap().seen = Some(held(&second).await);
                }
                _ => {}
            }
            let known = threads.get_mut(&root_id).unwrap();
            refresh(
                &room,
                &cache,
                &root_id,
                known,
                &removed.cloned().into_iter().collect(),
                &mut Vec::new(),
                &QueuedEdits(None, None),
            )
            .await;
            let latest = &known.shown.as_ref().expect("listed").latest;
            assert!(
                matches!(
                    &latest.body,
                    dirac_protocol::timeline::EventBody::Message { content, .. }
                        if content["body"] == expected
                ),
                "{step}: {:?}",
                latest.body
            );
        }
        let asked = edits_to_ask(&mut threads, Bundles::default());
        assert!(asked.is_empty(), "{asked:?}");
    }

    /// A page asked for before a sync skipped part of the room does not prove
    /// that a message has no edit; the same page asked for after it does.
    #[test]
    fn a_page_from_before_a_gap_proves_no_edit() {
        use matrix_sdk::{deserialized_responses::TimelineEvent, ruma::serde::Raw};

        use super::{Bundles, Changes, Listing, doubt_edits, edits_to_ask, take_page};

        let root_id = EventId::parse("$root").unwrap();
        let root = message("$root", 1, json!({ "msgtype": "m.text", "body": "asked" }));
        let reply = message("$reply", 2, json!({ "msgtype": "m.text", "body": "said" }));
        let page = || {
            let mut root = root.clone();
            root["unsigned"]["m.relations"]["m.thread"] = json!({
                "latest_event": reply, "count": 1, "current_user_participated": false,
            });
            let root = Raw::new(&root).unwrap().cast_unchecked();
            vec![TimelineEvent::from_plaintext(root)]
        };
        let known = Known {
            shown: Some(dirac_protocol::timeline::RoomThread {
                root_id: root_id.to_string(),
                root: Some(summary(&root, &[])),
                latest: summary(&reply, &[]),
                ts: 2,
                unread: Default::default(),
            }),
            edits_unsure: vec![root_id.clone()],
            ..Known::default()
        };
        let both = Bundles {
            roots: true,
            replies: true,
        };
        let mut threads = BTreeMap::from([(root_id, known)]);
        let mut listing = Listing::default();
        listing.start();

        doubt_edits(&mut threads);
        assert_eq!(listing.start_again(), None, "a page is on its way");
        let mut changes = Changes::default();
        let again = take_page(&mut listing, page(), None, &mut threads, &mut changes);
        assert!(again.is_some(), "the list is read again");
        assert!(threads.values().all(|known| known.listed.is_none()));

        take_page(&mut listing, page(), None, &mut threads, &mut changes);
        assert!(edits_to_ask(&mut threads, both).is_empty());
    }

    /// Whose edits are asked for: of the threads shown, the newest first, a
    /// few at a time, each event once, and none of those the homeserver's list
    /// told of. Events that keep failing do not hold up the others.
    #[test]
    fn edits_are_asked_for_a_few_at_a_time() {
        use super::{Bundles, EDITS_AT_ONCE, EDITS_FAILURES, Job, edits_to_ask, take_fetched};

        const THREADS: u64 = 8;
        let id = |name: &str, n: u64| EventId::parse(format!("${name}{n}")).unwrap();
        let known = |n: u64| {
            let summary = |name: &str| {
                let body = json!({ "msgtype": "m.text", "body": name });
                summary(&message(id(name, n).as_str(), n, body), &[])
            };
            Known {
                shown: Some(dirac_protocol::timeline::RoomThread {
                    root_id: id("root", n).to_string(),
                    root: Some(summary("root")),
                    latest: summary("reply"),
                    ts: n,
                    unread: Default::default(),
                }),
                edits_unsure: vec![id("reply", n), id("root", n)],
                listed: Some(Some(id("reply", n))),
                ..Known::default()
            }
        };
        let both = Bundles {
            roots: true,
            replies: true,
        };
        let roots = Bundles {
            roots: true,
            replies: false,
        };
        for (bundles, listed, expected) in [
            (both, true, 0),
            (roots, true, THREADS),
            (Bundles::default(), true, 2 * THREADS),
            // Not from the list: it tells nothing of them.
            (both, false, 2 * THREADS),
        ] {
            let mut threads: BTreeMap<_, _> = (0..THREADS)
                .map(|n| (id("root", n), known(n)))
                .chain([(
                    id("root", 99),
                    // Without a reply to show: not listed.
                    Known {
                        shown: None,
                        ..known(99)
                    },
                )])
                .collect();
            if !listed {
                threads.values_mut().for_each(|known| known.listed = None);
            }
            let mut asked = Vec::new();
            loop {
                let next = edits_to_ask(&mut threads, bundles);
                assert!(next.len() <= EDITS_AT_ONCE, "{next:?}");
                let more = edits_to_ask(&mut threads, bundles);
                assert!(
                    more.is_empty() || next.is_empty(),
                    "asked beside {next:?}: {more:?}"
                );
                if next.is_empty() {
                    break;
                }
                for job in next {
                    let Job::Edits(root, event) = job else {
                        panic!("{job:?}");
                    };
                    let answer = super::Fetched::Edits(root.clone(), event.clone(), vec![]);
                    take_fetched(answer, &mut threads, &mut super::Changes::default());
                    asked.push((threads[&root].shown.as_ref().unwrap().ts, event));
                }
            }
            assert_eq!(asked.len() as u64, expected, "{bundles:?} {asked:?}");
            assert!(asked.is_sorted_by(|a, b| a.0 >= b.0), "{asked:?}");
            let once: HashSet<_> = asked.iter().map(|(_, event)| event).collect();
            assert_eq!(once.len(), asked.len(), "{asked:?}");
        }

        let mut threads: BTreeMap<_, _> = (0..4).map(|n| (id("root", n), known(n))).collect();
        let first = edits_to_ask(&mut threads, roots);
        assert_eq!(first.len(), EDITS_AT_ONCE);
        let mut fail = |times: u32| {
            for known in threads.values_mut() {
                for failures in known.edits_asked.values_mut() {
                    *failures = times;
                }
            }
            edits_to_ask(&mut threads, roots).len()
        };
        assert_eq!(fail(EDITS_FAILURES - 1), 0, "a homeserver in trouble");
        assert_eq!(fail(EDITS_FAILURES), 1, "the one left");
    }

    /// The copy of an event in the homeserver's list brings its newest edit to
    /// the device's own copy, which is older; an older edit it does not bring.
    /// An edit in the list tells that the homeserver bundles them.
    #[tokio::test]
    async fn the_list_brings_a_roots_edit_to_the_copy_held() {
        use matrix_sdk::{deserialized_responses::TimelineEvent, ruma::serde::Raw};
        use matrix_sdk_base::event_cache::store::EventCacheStoreLockState;

        use super::Bundles;

        let edit = |id: &str, ts: u64, body: &str| {
            message(
                id,
                ts,
                json!({
                    "msgtype": "m.text", "body": format!("* {body}"),
                    "m.new_content": { "msgtype": "m.text", "body": body },
                    "m.relates_to": { "rel_type": "m.replace", "event_id": "$root" },
                }),
            )
        };
        let root = |edit: Option<Value>| {
            let mut root = message("$root", 1, json!({ "msgtype": "m.text", "body": "asked" }));
            if let Some(edit) = edit {
                root["unsigned"]["m.relations"]["m.replace"] = edit;
            }
            root
        };
        let with_reply = |mut root: Value, edited: bool| {
            let mut latest = message(
                "$reply",
                2,
                json!({
                    "msgtype": "m.text", "body": "an answer",
                    "m.relates_to": { "rel_type": "m.thread", "event_id": "$root" },
                }),
            );
            if edited {
                latest["unsigned"]["m.relations"]["m.replace"] = edit("$reply-edit", 3, "new");
            }
            root["unsigned"]["m.relations"]["m.thread"] = json!({
                "latest_event": latest, "count": 1, "current_user_participated": false,
            });
            root
        };
        let event =
            |json: &Value| TimelineEvent::from_plaintext(Raw::new(json).unwrap().cast_unchecked());

        let (first, second) = (edit("$1", 3, "first"), edit("$2", 4, "second"));
        for (held, listed, shown) in [
            (None, None, "asked"),
            (None, Some(&first), "first"),
            (Some(&first), Some(&second), "second"),
            (Some(&second), Some(&first), "second"),
            (Some(&first), None, "first"),
        ] {
            let server = MatrixMockServer::new().await;
            let client = server.client_builder().build().await;
            let room_id = room_id!("!room:example.org");
            let room = crate::account::fake::sync_joined_room(&server, &client, room_id).await;
            let (cache, _handles) = crate::util::room_event_cache(&room).await.unwrap();
            let mut own = root(held.cloned());
            // Held on its own, as what a sync brings is not.
            own["room_id"] = json!(room_id);
            {
                let lock = client.event_cache_store().lock().await.unwrap();
                let (EventCacheStoreLockState::Clean(store)
                | EventCacheStoreLockState::Dirty(store)) = lock;
                store.save_event(room_id, event(&own)).await.unwrap();
            }
            let mut known = Known::default();
            super::take_root(&mut known, event(&with_reply(root(listed.cloned()), false)));
            super::refresh(
                &room,
                &cache,
                &EventId::parse("$root").unwrap(),
                &mut known,
                &HashSet::new(),
                &mut Vec::new(),
                &super::QueuedEdits(None, None),
            )
            .await;
            let read = known.shown.expect("listed").root.expect("the root").body;
            assert!(
                matches!(
                    &read,
                    dirac_protocol::timeline::EventBody::Message { content, .. }
                        if content["body"] == shown
                ),
                "{shown}: {read:?}"
            );
        }

        for (of_root, of_reply) in [(false, false), (true, false), (false, true), (true, true)] {
            let mut bundles = Bundles::default();
            bundles.see(&[
                event(&with_reply(root(of_root.then(|| first.clone())), of_reply)),
                event(&with_reply(root(None), false)),
            ]);
            assert_eq!((bundles.roots, bundles.replies), (of_root, of_reply));
        }
    }

    /// A homeserver whose pages of a thread's replies lead back to one it gave
    /// before: they are asked for once each, and the thread is not told as
    /// having no reply.
    #[tokio::test]
    async fn pages_of_replies_that_lead_in_a_circle_end() {
        use matrix_sdk::test_utils::wiremock::{
            Mock, Request, ResponseTemplate,
            matchers::{method, path_regex},
        };

        for (circle, pages) in [(&["a", "b"][..], 3), (&["a"][..], 2)] {
            let server = MatrixMockServer::new().await;
            let client = server.client_builder().build().await;
            let room_id = room_id!("!room:example.org");
            let room = crate::account::fake::sync_joined_room(&server, &client, room_id).await;
            Mock::given(method("GET"))
                .and(path_regex("/relations/"))
                .respond_with(move |request: &Request| {
                    let from = request.url.query_pairs().find(|(key, _)| key == "from");
                    let at = from.and_then(|(_, from)| circle.iter().position(|t| *t == from));
                    let next = circle[at.map_or(0, |at| (at + 1) % circle.len())];
                    ResponseTemplate::new(200)
                        .set_body_json(json!({ "chunk": [], "next_batch": next }))
                })
                .mount(server.server())
                .await;
            let root = EventId::parse("$root").unwrap();
            let job = super::Job::Replies(root.clone());
            let nothing = HashSet::new();
            let asked = super::ask(&room, &nothing, &job);
            let answer = tokio::time::timeout(std::time::Duration::from_secs(5), asked)
                .await
                .expect("the pages end")
                .unwrap();
            let requests = server.server().received_requests().await.unwrap();
            let requests = requests
                .iter()
                .filter(|r| r.url.path().contains("/relations/"));
            assert_eq!(requests.count(), pages);
            let mut threads = BTreeMap::from([(root.clone(), Known::default())]);
            super::take_fetched(answer, &mut threads, &mut super::Changes::default());
            assert!(!threads[&root].emptied, "told as having no reply");
        }
    }

    /// The device's store fails as a room's threads are listed again: what
    /// was shown stays, though this device cannot say whether it was deleted
    /// since, and it is looked up again until it can.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_failed_look_up_takes_no_thread_off_the_list() {
        use std::{sync::Arc, time::Duration};

        use dirac_protocol::{Down, rooms::RoomParams};

        const HALL: &str = "!hall:example.org";
        let room_id = room_id!("!hall:example.org");
        for deleted in [false, true] {
            let (account, active, dir, _) = crate::account::auth::tests::signed_in(|request| {
                let path = &request.path;
                if path.ends_with("/sync") {
                    std::thread::sleep(Duration::from_millis(100));
                    return Some((200, json!({ "pos": "1" })));
                }
                if path.contains("/join") {
                    return Some((200, json!({ "room_id": HALL })));
                }
                if path.contains("/threads") {
                    let mut root = message(
                        "$root",
                        1,
                        json!({ "msgtype": "m.text", "body": "a question" }),
                    );
                    let reply = message(
                        "$reply",
                        2,
                        json!({
                            "msgtype": "m.text", "body": "an answer",
                            "m.relates_to": { "rel_type": "m.thread", "event_id": "$root" },
                        }),
                    );
                    root["unsigned"]["m.relations"]["m.thread"] = json!({
                        "latest_event": reply, "count": 1, "current_user_participated": true,
                    });
                    return Some((200, json!({ "chunk": [root] })));
                }
                path.contains("/relations/")
                    .then(|| (200, json!({ "chunk": [] })))
            })
            .await;
            active.client.join_room_by_id(room_id).await.unwrap();
            let list = || {
                let (sender, messages) = tokio::sync::mpsc::unbounded_channel();
                let connection = crate::conn::Connection::new(Arc::new(move |message| {
                    let _ = sender.send(message);
                }));
                let active = active.clone();
                let stream = tokio::spawn(async move {
                    let emitter = crate::conn::Emitter::new(connection, 1);
                    let params = RoomParams {
                        room_id: HALL.to_owned(),
                    };
                    active.threads_stream(params, &emitter).await
                });
                (stream, messages)
            };
            // What is listed: the replies' texts, and whether it is all.
            let next = async |messages: &mut tokio::sync::mpsc::UnboundedReceiver<Down>,
                              within: Duration| {
                tokio::time::timeout(within, messages.recv()).await.ok()
            };
            let complete = async |messages: &mut tokio::sync::mpsc::UnboundedReceiver<Down>| {
                loop {
                    let message = next(messages, Duration::from_secs(10)).await;
                    let message = serde_json::to_value(message.expect("told").unwrap()).unwrap();
                    if message["data"].is_array() && message["partial"] != json!(true) {
                        return message["data"].clone();
                    }
                }
            };
            let answer = |rows: &Value| rows.to_string().matches("an answer").count();

            let (stream, mut messages) = list();
            assert_eq!(answer(&complete(&mut messages).await), 1);
            stream.abort();
            let _ = stream.await;
            if deleted {
                let cache = active.client.event_cache().unwrap();
                let reply = matrix_sdk::ruma::OwnedEventId::try_from("$reply").unwrap();
                cache
                    .apply_known_redactions(room_id, &[reply])
                    .await
                    .unwrap();
            }

            let store = state_store_in(&dir).expect("the state store");
            let store = rusqlite::Connection::open(store).unwrap();
            store.busy_timeout(Duration::from_secs(5)).unwrap();
            let rename = |from: &str, to: &str| {
                store
                    .execute_batch(&format!("ALTER TABLE {from} RENAME TO {to}"))
                    .unwrap();
            };
            rename("kv_blob", "kv_blob_away");
            let (stream, mut messages) = list();
            let first = next(&mut messages, Duration::from_secs(10)).await;
            let first = serde_json::to_value(first.expect("told").unwrap()).unwrap();
            assert_eq!(answer(&first["data"]), 1, "{first}");
            // Also as the homeserver's answers come, and after another look.
            if let Some(message) = next(&mut messages, Duration::from_millis(2500)).await {
                panic!("told while nothing is sure: {message:?}");
            }

            rename("kv_blob_away", "kv_blob");
            let rows = complete(&mut messages).await;
            assert_eq!(answer(&rows), usize::from(!deleted), "{rows}");
            stream.abort();
            drop(store);
            drop(active);
            account.shutdown().await;
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// The empty list asks for more, since its end is on the screen, and the
    /// first page answers it: also when both reach the stream at once, and
    /// when it asked just before the threads of that page came to it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_first_page_answers_who_asked_before_it() {
        use std::sync::Arc;

        use dirac_protocol::rooms::RoomParams;
        use tokio::time::{Duration, sleep};

        // Which of the two the stream takes first is chance.
        const ROOMS: usize = 4;
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(|request| {
            let path = &request.path;
            if path.ends_with("/sync") {
                std::thread::sleep(Duration::from_millis(100));
                return Some((200, json!({ "pos": "1" })));
            }
            if path.ends_with("/join") {
                let room = path.split('/').find(|part| part.contains("hall"))?;
                let room = room.replace("%21", "!").replace("%3A", ":");
                return Some((200, json!({ "room_id": room })));
            }
            if path.contains("/threads") {
                let thread = |id: &str, started, active| {
                    let text = json!({ "msgtype": "m.text", "body": id });
                    let mut root = message(id, started, text);
                    let reply = message(
                        &format!("{id}-reply"),
                        active,
                        json!({
                            "msgtype": "m.text", "body": "an answer",
                            "m.relates_to": { "rel_type": "m.thread", "event_id": id },
                        }),
                    );
                    root["unsigned"]["m.relations"]["m.thread"] = json!({
                        "latest_event": reply, "count": 1, "current_user_participated": true,
                    });
                    root
                };
                // By activity, as the one that started first tells: no list
                // to read to its end.
                let page = [thread("$old", 1, 10), thread("$new", 5, 6)];
                return Some((200, json!({ "chunk": page, "next_batch": "next" })));
            }
            path.contains("/relations/")
                .then(|| (200, json!({ "chunk": [] })))
        })
        .await;
        let mut pages = Vec::new();
        for at in 0..ROOMS {
            let id = format!("!hall{at}x:example.org");
            let room_id = matrix_sdk::ruma::OwnedRoomId::try_from(id.clone()).unwrap();
            active.client.join_room_by_id(&room_id).await.unwrap();
            let asked = || {
                let log = log.lock().unwrap();
                let of = |line: &&String| {
                    line.contains(&format!("hall{at}x")) && line.contains("/threads")
                };
                log.iter().filter(of).count()
            };
            let params = RoomParams { room_id: id };
            let (sender, mut messages) = tokio::sync::mpsc::unbounded_channel();
            let late = Arc::new(std::sync::Mutex::new(Vec::new()));
            let connection = crate::conn::Connection::new(Arc::new({
                let (active, late) = (active.clone(), late.clone());
                let came = std::sync::Once::new();
                move |message| {
                    if matches!(message, dirac_protocol::Down::Diff { .. }) {
                        came.call_once(|| {
                            *late.lock().unwrap() = active.thread_listings.more(&room_id);
                        });
                    }
                    let _ = sender.send(message);
                }
            }));
            let emitter = crate::conn::Emitter::new(connection, 1);
            let mut stream = std::pin::pin!(active.threads_stream(params.clone(), &emitter));
            // Until it listed what it had, and asked for the first page.
            tokio::select! {
                _ = &mut stream => panic!("the stream ended"),
                message = messages.recv() => assert!(message.is_some()),
            }
            // Held up, as on a busy device, while both come.
            let more = {
                let active = active.clone();
                tokio::spawn(async move { active.more_threads(params).await })
            };
            sleep(Duration::from_millis(300)).await;
            assert_eq!(asked(), 1);
            let settled = async {
                more.await.unwrap().expect("told");
                let late = late.lock().unwrap().pop().expect("the threads came");
                late.await.expect("answered").expect("listed");
                sleep(Duration::from_millis(100)).await;
            };
            tokio::select! {
                _ = &mut stream => panic!("the stream ended"),
                () = settled => {}
            }
            pages.push(asked());
        }
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(pages, [1; ROOMS], "pages asked for, room by room");
    }

    /// The list is closed and opened again at once, while the stream before is
    /// still busy: the new one waits for what that one knew, and shows the
    /// threads at once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_list_opened_as_it_is_closed_goes_on_where_it_was() {
        use std::sync::Arc;

        use dirac_protocol::{Down, Subscribe, rooms::RoomParams};
        use tokio::time::{Duration, timeout};

        const HALL: &str = "!hall:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|request| {
            let path = &request.path;
            if path.ends_with("/sync") {
                std::thread::sleep(Duration::from_millis(100));
                return Some((200, json!({ "pos": "1" })));
            }
            if path.contains("/join") {
                return Some((200, json!({ "room_id": HALL })));
            }
            if path.contains("/threads") {
                let text = json!({ "msgtype": "m.text", "body": "a question" });
                let mut root = message("$root", 1, text);
                let reply = message(
                    "$reply",
                    2,
                    json!({
                        "msgtype": "m.text", "body": "an answer",
                        "m.relates_to": { "rel_type": "m.thread", "event_id": "$root" },
                    }),
                );
                root["unsigned"]["m.relations"]["m.thread"] = json!({
                    "latest_event": reply, "count": 1, "current_user_participated": true,
                });
                return Some((200, json!({ "chunk": [root] })));
            }
            path.contains("/relations/")
                .then(|| (200, json!({ "chunk": [] })))
        })
        .await;
        active
            .client
            .join_room_by_id(room_id!("!hall:example.org"))
            .await
            .unwrap();
        let (sender, mut messages) = tokio::sync::mpsc::unbounded_channel();
        let conn = crate::conn::Connection::new(Arc::new(move |message| {
            let whole = matches!(
                &message,
                Down::Snap {
                    sub: 1,
                    partial: false,
                    ..
                }
            );
            let _ = sender.send(message);
            if whole {
                // The first stream is busy as it is closed.
                std::thread::sleep(Duration::from_millis(500));
            }
        }));
        let subscribe = |id| {
            let params = RoomParams {
                room_id: HALL.to_owned(),
            };
            account.subscribe(&conn, id, Subscribe::Threads(params), None);
        };
        // The first snapshot of a subscription that is complete, or any.
        let mut snap = async |id: u32, complete: bool| {
            let found = async {
                loop {
                    match messages.recv().await.expect("the connection is open") {
                        Down::Snap {
                            sub, data, partial, ..
                        } if sub == id && !(partial && complete) => {
                            break data;
                        }
                        _ => {}
                    }
                }
            };
            timeout(Duration::from_secs(10), found).await.expect("told")
        };
        subscribe(1);
        snap(1, true).await;
        conn.remove_sub(1);
        subscribe(2);
        let rows = snap(2, false).await;
        assert!(rows.to_string().contains("an answer"), "{rows}");

        conn.close();
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The SDK's state store below `dir`.
    fn state_store_in(dir: &std::path::Path) -> Option<std::path::PathBuf> {
        std::fs::read_dir(dir).ok()?.flatten().find_map(|entry| {
            let path = entry.path();
            if path.is_dir() {
                return state_store_in(&path);
            }
            path.file_name()
                .is_some_and(|name| name == "matrix-sdk-state.sqlite3")
                .then_some(path)
        })
    }

    /// What failed is asked again, later each time; what did not reach the
    /// homeserver also at the room's next touch, which does not make the wait
    /// after it longer; what the homeserver refuses for good is left, but for
    /// its list of threads and a thread's replies.
    #[tokio::test]
    async fn what_failed_is_asked_again() {
        use matrix_sdk::ruma::time::{Duration, Instant};

        use super::{Again, Failed, Job, Listing};
        use crate::account::replies::tests::http_error;

        let first = || Listing::default().start();

        let failed = |job: Job, times: u32, status: u16, body: Value| Failed {
            job,
            times,
            ran: Duration::ZERO,
            error: Box::new(http_error(status, body)),
        };
        let wait = |again: &Again| again.0[0].at.saturating_duration_since(Instant::now());
        let root = EventId::parse("$root").unwrap();
        let refused = json!({ "errcode": "M_NOT_FOUND", "error": "no" });
        let broken = json!({ "errcode": "M_UNKNOWN", "error": "no" });

        // Refused: an event that is not there is left, the list is not.
        let mut again = Again::default();
        let edits = Job::Edits(root.clone(), root.clone());
        assert!(!again.take(&failed(edits.clone(), 1, 404, refused.clone())));
        assert!(again.0.is_empty());
        assert!(again.take(&failed(Job::Replies(root.clone()), 1, 403, refused.clone())));
        again.0.clear();
        assert!(again.take(&failed(Job::List(first()), 1, 404, refused)));
        // The homeserver was reached: a touch does not end the wait.
        again.touched();
        assert!(
            wait(&again) > Duration::from_millis(500),
            "{:?}",
            wait(&again)
        );
        let due = again.due().await;
        assert!(matches!(due[..], [(Job::List(_), 1)]), "{due:?}");
        assert!(again.0.is_empty());

        // The waits grow up to a minute, and the homeserver's own counts.
        for (times, body, status, least, most) in [
            (3, broken.clone(), 500, 3, 4),
            (30, broken, 500, 59, 60),
            (
                1,
                json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "slow", "retry_after_ms": 20_000 }),
                429,
                19,
                20,
            ),
        ] {
            assert!(again.take(&failed(edits.clone(), times, status, body)));
            let waits = wait(&again);
            assert!(
                waits > Duration::from_secs(least) && waits <= Duration::from_secs(most),
                "{status} after {times}: {waits:?}"
            );
            again.0.clear();
        }

        // Not reached: asked again at once when the room is touched.
        let unreached = matrix_sdk::reqwest::get("http://127.0.0.1:1")
            .await
            .expect_err("nobody answers");
        let lost = Failed {
            job: Job::List(first()),
            times: 10,
            ran: Duration::ZERO,
            error: Box::new(matrix_sdk::Error::Http(Box::new(
                matrix_sdk::HttpError::Reqwest(unreached),
            ))),
        };
        assert!(again.take(&lost));
        assert!(wait(&again) > Duration::from_secs(30), "{:?}", wait(&again));
        again.touched();
        let due = tokio::time::timeout(Duration::from_secs(5), again.due()).await;
        assert!(matches!(due.as_deref(), Ok([(Job::List(_), 9)])), "{due:?}");

        // Touched again and again while the way is still broken: each early
        // try fails, and the wait after them stays the first one's.
        let lose = |job: Job, times: u32| async move {
            let error = matrix_sdk::reqwest::get("http://127.0.0.1:1")
                .await
                .expect_err("nobody answers");
            Failed {
                job,
                times,
                ran: Duration::ZERO,
                error: Box::new(matrix_sdk::Error::Http(Box::new(
                    matrix_sdk::HttpError::Reqwest(error),
                ))),
            }
        };
        let mut again = Again::default();
        assert!(again.take(&lose(edits.clone(), 1).await));
        for touch in 0..8 {
            again.touched();
            let due = tokio::time::timeout(Duration::from_secs(5), again.due())
                .await
                .expect("asked again at the touch");
            let [(job, times)] = &due[..] else {
                panic!("touch {touch}: {due:?}");
            };
            // As the room's loop does: a failure counts one more than given.
            assert!(again.take(&lose(job.clone(), times + 1).await));
        }
        assert!(
            wait(&again) <= Duration::from_secs(1),
            "after eight early tries: {:?}",
            wait(&again)
        );
    }

    /// The homeserver's list is newer than what an earlier stream of the room
    /// kept, and does not take a copy that can be read for one that cannot.
    #[test]
    fn the_list_replaces_what_was_kept() {
        use matrix_sdk::{deserialized_responses::TimelineEvent, ruma::serde::Raw};

        use super::{Changes, Fetched, take_fetched};

        let root_with = |reply: &str, ts: u64| {
            let mut root = message(
                "$root",
                1,
                json!({ "msgtype": "m.text", "body": "a question" }),
            );
            root["unsigned"]["m.relations"]["m.thread"] = json!({
                "latest_event": message(reply, ts, json!({
                    "msgtype": "m.text", "body": reply,
                    "m.relates_to": { "rel_type": "m.thread", "event_id": "$root" },
                })),
                "count": 1, "current_user_participated": false,
            });
            TimelineEvent::from_plaintext(Raw::new(&root).unwrap().cast_unchecked())
        };
        let mut threads = BTreeMap::new();
        for (listed, ts, expected) in [
            ("$old", 2, "$old"),
            ("$new", 5, "$new"),
            ("$older", 3, "$new"),
        ] {
            take_fetched(
                Fetched::List(vec![root_with(listed, ts)], None),
                &mut threads,
                &mut Changes::default(),
            );
            let known: &Known = threads.values().next().unwrap();
            let latest = known
                .latest
                .as_ref()
                .unwrap()
                .event_id()
                .unwrap()
                .to_owned();
            assert_eq!(latest.as_str(), expected);
        }
    }
}
