//! Timelines: the `timeline` stream and the commands that act on one.
//!
//! Message content crosses the protocol as raw JSON in both directions. The
//! SDK's typed content drops fields it does not know, and Dirac relies on
//! several such fields, so events are sent with `send_raw` and rendered from
//! the JSON the SDK kept.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

use dirac_protocol::{
    BackendError, ErrorCode, Json, ListOp, UserRef,
    notifications::Matched,
    rooms::{EventIdResult, MarkRoomReadParams, RoomParams},
    timeline::{
        Cancelled, Change, Direction, EditParams, Edited, Embedded, EventBody, EventItem,
        EventParams, EventSummary, FillGapParams, Focus, GapFilled, InReplyTo, ItemParams,
        MarkReadParams, PaginateParams, Paginated, PollAnswer, PollState, PollVotes, ReactParams,
        ReactionGroup, ReactionSender, Receipt, RedactParams, SendAttachmentParams,
        SendConfirmedParams, SendParams, Sent, Shield, ThreadSummary, TimelineItem, TimelineParams,
        VirtualItem,
    },
};
use eyeball::SharedObservable;
use eyeball_im::VectorDiff;
use futures_util::{StreamExt, future::OptionFuture};
use matrix_sdk::{
    TransmissionProgress,
    deserialized_responses::TimelineEvent,
    event_cache::{EventsOrigin, RoomEventCacheUpdate, ThreadEventCacheUpdate},
    room::Receipts,
    ruma::{
        EventId, OwnedEventId, OwnedRoomId, OwnedTransactionId, OwnedUserId, RoomId, TransactionId,
        UserId,
        api::client::receipt::create_receipt::v3::ReceiptType,
        events::{
            poll::start::PollKind,
            relation::RelationType,
            room::message::{MessageType, RoomMessageEventContent},
        },
        serde::Raw,
        time::Instant,
    },
    send_queue::{RoomSendQueueUpdate, SendHandle},
    sleep::sleep,
    store::{DependentQueuedRequestKind, QueuedRequestKind},
};

use matrix_sdk_ui::timeline::{
    EventSendState, EventTimelineItem, MsgLikeContent, MsgLikeKind, PollEnding, PollReferences,
    Profile, SendTarget, TimelineBuilder, TimelineDetails, TimelineEventFocusThreadMode,
    TimelineEventItemId, TimelineEventShieldState, TimelineEventShieldStateCode, TimelineFocus,
    TimelineItemContent, TimelineItemKind, TimelineReadReceiptTracking, VirtualTimelineItem,
};
use serde_json::{Value, json};
use tokio::sync::{
    broadcast::{
        self,
        error::{RecvError, TryRecvError},
    },
    watch,
};

use super::{
    Active,
    gaps::{
        CatchUp, Filler, Gapped, Gaps, GapsChanged, Retry, Shown, fill_newest_gap,
        fill_until_answered,
    },
    kept::KeptAct,
    ledger::{Scope, ThreadView},
    spaces::{ReadError, ReadWrites, clear_unread_mark, next_try},
    walks::{Walk, page_config},
};
use crate::{
    conn::Emitter,
    error::{Context, Result},
    util::{clamp_u32, in_own_task, raw_value},
};

/// How many events around an event the homeserver is asked for to place
/// a read marker against it, and how many pages of how many events after
/// that are read at most.
const READ_ORDER_CONTEXT: u32 = 20;
const READ_ORDER_PAGES: usize = 5;
const READ_ORDER_PAGE: u32 = 100;

/// Why the order of two events of a room is not known.
#[derive(Debug)]
pub(super) enum Unplaced {
    /// The homeserver cannot be asked now, or does not answer.
    NotNow,
    /// It does not say, or it is too far to read.
    Unknown,
}

impl From<matrix_sdk::Error> for Unplaced {
    fn from(error: matrix_sdk::Error) -> Self {
        match error.may_pass() {
            true => Unplaced::NotNow,
            false => Unplaced::Unknown,
        }
    }
}
/// How many timelines stay built after their last stream closed. Reopening
/// one of them is instant, with its items, their IDs and the history paged
/// back as they were: a timeline built again shows every row anew.
const KEPT: usize = 16;
/// Under the system's memory pressure a timeline nothing holds is let go
/// once unused for this long: a stream the page closes to open it again at
/// once (a new subscription to the same room) finds it still there.
const PRESSURE_IDLE_MS: u64 = 30_000;
/// A timeline whose stream ended because its page's connection did (the
/// page connects again and opens its streams anew, the room on screen
/// among them) stays this long even under pressure.
const RECONNECT_MS: u64 = 10 * 60_000;
/// How many sent events' JSON is remembered for their local echoes.
const REMEMBERED: usize = 64;
/// How long a read just written is not written again though no sync has
/// brought it back.
const READ_COMES_BACK: std::time::Duration = std::time::Duration::from_secs(30);
/// How long an edit waits for the homeserver, and for the message it edits
/// to be sent.
const EDIT_WAIT: std::time::Duration = std::time::Duration::from_secs(30);
/// How long an edit is tried again while nothing of it could be sent.
const EDIT_UNSENT: std::time::Duration = std::time::Duration::from_secs(120);
/// The pauses between tries of an edit.
const EDIT_PAUSES: [std::time::Duration; 4] = [
    std::time::Duration::from_secs(2),
    std::time::Duration::from_secs(5),
    std::time::Duration::from_secs(10),
    std::time::Duration::from_secs(20),
];

type SdkTimeline = matrix_sdk_ui::Timeline;
type SdkItem = matrix_sdk_ui::timeline::TimelineItem;

#[derive(Clone, PartialEq, Eq, Hash)]
struct Key {
    room_id: OwnedRoomId,
    focus: Focus,
    show_hidden: bool,
}

/// A built timeline, by what it was built for, and when it was last used.
type Built = (Key, Arc<SdkTimeline>, Arc<Mutex<LastUse>>);

/// When a built timeline was last used, and how its last stream ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct LastUse {
    /// Milliseconds since the epoch.
    at: u64,
    /// Its last stream ended because the page's connection did, not because
    /// the page closed it.
    connection_ended: bool,
}

impl LastUse {
    fn now() -> Self {
        Self {
            at: now_ms(),
            connection_ended: false,
        }
    }

    /// Whether the system's memory pressure may take the timeline, when
    /// nothing holds it: no screen can be showing it.
    fn may_go_under_pressure(self, now: u64) -> bool {
        let idle = now.saturating_sub(self.at);
        idle >= PRESSURE_IDLE_MS && (!self.connection_ended || idle >= RECONNECT_MS)
    }
}

fn now_ms() -> u64 {
    u64::from(matrix_sdk::ruma::MilliSecondsSinceUnixEpoch::now().0)
}

/// Records, as a timeline's stream ends, when and how it did. Made after the
/// stream's hold on the timeline, so that it is dropped first: the timeline
/// is never held by nothing with its use still dated at the stream's start.
struct StreamUse {
    used: Arc<Mutex<LastUse>>,
    connection: Arc<crate::conn::Connection>,
}

impl Drop for StreamUse {
    fn drop(&mut self) {
        *self.used.lock().unwrap() = LastUse {
            at: now_ms(),
            connection_ended: self.connection.is_closing(),
        };
    }
}

/// Where the rooms that have a built timeline are subscribed to.
pub(super) trait Subscriptions:
    matrix_sdk::SendOutsideWasm + matrix_sdk::SyncOutsideWasm
{
    /// Replaces the whole set of subscribed rooms.
    fn set<'a>(&'a self, rooms: &'a [&'a RoomId]) -> matrix_sdk::BoxFuture<'a, ()>;
}

impl Subscriptions for matrix_sdk_ui::sync_service::SyncService {
    fn set<'a>(&'a self, rooms: &'a [&'a RoomId]) -> matrix_sdk::BoxFuture<'a, ()> {
        Box::pin(async move {
            self.room_list_service().set_room_subscriptions(rooms).await;
        })
    }
}

/// Numbers the timelines a backend builds, from a number of its own on
/// (`util::own_number`). A page outlives its backend (a worker the browser
/// ended, a newer build's, a server started again) and names a message by the
/// ID the last one gave it, as in a question about it that is still open:
/// here that ID must be no other message's.
pub(super) struct Numbers {
    first: u64,
    next: AtomicU64,
}

impl Default for Numbers {
    fn default() -> Self {
        let first = crate::util::own_number();
        Self {
            first,
            next: AtomicU64::new(first),
        }
    }
}

impl Numbers {
    /// Where everything counts from that a page may compare with what it
    /// heard of an earlier backend.
    pub(super) fn first(&self) -> u64 {
        self.first
    }

    fn next(&self) -> u64 {
        self.next.fetch_add(1, Ordering::Relaxed)
    }
}

#[derive(Default)]
pub(crate) struct Timelines {
    /// The timelines built, least recently used first.
    built: tokio::sync::Mutex<VecDeque<Built>>,
    /// The rooms about to get a timeline, one after another: subscribed to
    /// with the first. See [`Timelines::expect_rooms`].
    expected: Mutex<Vec<OwnedRoomId>>,
    /// The rooms subscribed to without a timeline, for a brief sync. See
    /// [`Timelines::subscribe_also`].
    also: Mutex<Vec<OwnedRoomId>>,
    /// Distinguishes item IDs from different builds of a timeline.
    pub(super) numbers: Numbers,
    /// The JSON of events this device sent, by transaction ID, for showing
    /// their local echoes exactly as sent.
    sent: Mutex<VecDeque<(String, Value)>>,
    /// Edits saved while the message they edit was on its way, by what they
    /// edit, newest last: shown on that message until the homeserver gives
    /// an edit of it back. See [`Timelines::queued_edit`].
    queued_edits: Mutex<VecDeque<QueuedEdit>>,
    /// The messages whose queued edit was kept or forgotten, by event ID:
    /// lists that show them outside a timeline read them again.
    pub(super) queued_changed: QueuedChanged,
    /// The send queue's handles of the events this device queued lately,
    /// with their rooms, for calling one back before its local echo is in a
    /// timeline.
    handles: Mutex<VecDeque<(OwnedRoomId, matrix_sdk::send_queue::SendHandle)>>,
    /// The transaction IDs callers chose, by room, while a call checks
    /// whether the room's queue has its message and queues it: one call at a
    /// time for each.
    admitting: Admitting,
    /// Whether each poll end by someone other than the poll's creator
    /// counts, by its event ID: see [`Timelines::end_counts`].
    poll_ends: Mutex<HashMap<OwnedEventId, bool>>,
    /// The events that replies answer, as the timelines do not hold them.
    pub(super) replies: super::replies::Replies,
    /// Reads of each room, one at a time: see [`Active::read_turn`].
    reads: Mutex<HashMap<OwnedRoomId, Arc<tokio::sync::Mutex<Option<OwnedEventId>>>>>,
    /// The read of what the user has seen that was last written in each room,
    /// and when: see [`Active::just_written`].
    seen_written: Mutex<HashMap<OwnedRoomId, (OwnedEventId, Instant)>>,
    /// The rooms whose gaps `fill_gap` changed, for their streams to mark them
    /// again.
    pub(super) gaps_changed: GapsChanged,
    /// The live timelines and threads that a stream shows.
    shown: Shown,
}

/// What a queued edit edits: a message by the transaction ID this device
/// sent it with, or by its event ID.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum EditTarget {
    Sent(String),
    Event(String),
}

/// An edit in the send queue: what it edits, the transaction ID of its own
/// request once it has one, and the new content. It is what the message
/// says until an edit of it comes that was not known here when it was
/// saved: this one back from the homeserver, or a newer one from anywhere.
#[derive(Clone)]
pub(super) struct QueuedEdit {
    target: EditTarget,
    request: Option<String>,
    content: Value,
    /// Refused by the homeserver for good: the message shows what others
    /// see while the queue keeps it, to be tried again or canceled.
    failed: bool,
    /// When it was saved, by this device's clock.
    saved_at: u64,
    /// The edits of the message known here when it was saved.
    known_before: HashSet<String>,
    /// What the earlier edits of the message this device queued said, which
    /// this one replaced: one of them coming back is no newer edit.
    earlier_contents: Vec<Value>,
}

/// Tells of the messages whose queued edit changed, by event ID.
pub(crate) struct QueuedChanged(tokio::sync::broadcast::Sender<String>);

impl Default for QueuedChanged {
    fn default() -> Self {
        Self(tokio::sync::broadcast::channel(64).0)
    }
}

impl std::ops::Deref for QueuedChanged {
    type Target = tokio::sync::broadcast::Sender<String>;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

/// How far behind the homeserver's this device's clock may be: an edit sent
/// longer than this before a queued one was saved is an older one, though
/// only now known here.
const CLOCK_SLACK_MS: u64 = 5 * 60 * 1000;

/// An edit of a message known here: its event ID, when it was sent, and
/// its new content.
pub(super) type KnownEdit = (String, Option<u64>, Option<Value>);

/// The edits of a message the room's event cache holds.
pub(super) async fn edits_known_here(room: &matrix_sdk::Room, event_id: &str) -> HashSet<String> {
    let Ok(event_id) = EventId::parse(event_id) else {
        return HashSet::new();
    };
    let Some((cache, _handles)) = crate::util::room_event_cache(room).await else {
        return HashSet::new();
    };
    cache
        .find_event_relations(&event_id, Some(vec![RelationType::Replacement]))
        .await
        .unwrap_or_default()
        .iter()
        .filter_map(|edit| edit.event_id().map(|id| id.to_string()))
        .collect()
}

/// A room's turn to write its read marker, holding the marker this run
/// wrote last for it.
pub(super) type ReadTurn = tokio::sync::OwnedMutexGuard<Option<OwnedEventId>>;

type Admitting =
    Arc<Mutex<HashMap<(OwnedRoomId, OwnedTransactionId), Arc<tokio::sync::Mutex<()>>>>>;

/// A call's turn with the transaction ID it chose, in its room, until it has
/// queued its message or given up.
pub(super) struct Turn {
    key: (OwnedRoomId, OwnedTransactionId),
    lock: Arc<tokio::sync::Mutex<()>>,
    guard: Option<tokio::sync::OwnedMutexGuard<()>>,
    admitting: Admitting,
}

impl Drop for Turn {
    fn drop(&mut self) {
        self.guard.take();
        let mut admitting = self.admitting.lock().unwrap();
        // Only the map and this turn have the lock: no call waits for it.
        if Arc::strong_count(&self.lock) == 2 {
            admitting.remove(&self.key);
        }
    }
}

/// What a call that may have chosen its transaction ID does.
enum Admitted {
    /// It queues its message: under the ID it chose, if it chose one, in its
    /// turn with that ID.
    Queue(Option<(OwnedTransactionId, Turn)>),
    /// The room's queue has this message under the ID already.
    Already(OwnedTransactionId),
}

/// The answer to a call whose message the room's queue has already.
fn already(txn_id: OwnedTransactionId) -> Sent {
    Sent {
        txn_id: txn_id.to_string(),
        already: true,
    }
}

/// The `msgtype` the SDK gives a file of this media type.
fn attachment_msgtype(mime_type: &mime::Mime) -> &'static str {
    match mime_type.type_() {
        mime::IMAGE => "m.image",
        mime::AUDIO => "m.audio",
        mime::VIDEO => "m.video",
        _ => "m.file",
    }
}

impl Timelines {
    /// Keeps every timeline from being opened until it is dropped.
    #[cfg(test)]
    pub(super) async fn hold(&self) -> impl Sized + '_ {
        self.built.lock().await
    }

    /// As if the last read of every room was written long ago.
    #[cfg(test)]
    pub(super) fn forget_when_read_was_written(&self) {
        self.seen_written.lock().unwrap().clear();
    }

    /// Whether a poll's end counts. Its creator's always do; anyone else's
    /// if they may remove others' messages (MSC3381), decided once, by the
    /// power levels when this account first shows the end, and kept while
    /// it runs, as v1.9.3 kept the end it accepted: a later promotion or
    /// demotion doesn't close or reopen a poll. Ends shown before the room's
    /// power levels are known count once they are. An end this device sent
    /// that the homeserver hasn't acknowledged is judged anew each time.
    fn end_counts(&self, ending: &PollEnding, creator: &UserId, marks: &Marks) -> bool {
        if ending.sender == creator {
            return true;
        }
        let Some(event_id) = &ending.event_id else {
            return marks.may_end_polls_of_others(&ending.sender);
        };
        // One lock for the lookup and the first verdict: two timelines that
        // show the end at once keep the same one.
        let mut verdicts = self.poll_ends.lock().unwrap();
        if let Some(counts) = verdicts.get(event_id) {
            return *counts;
        }
        if marks.power.is_none() {
            return false;
        }
        *verdicts
            .entry(event_id.clone())
            .or_insert_with(|| marks.may_end_polls_of_others(&ending.sender))
    }

    /// The built live timelines of a room: one for each way of showing
    /// hidden events that was asked for.
    pub(super) async fn live_of(&self, room_id: &matrix_sdk::ruma::RoomId) -> Vec<bool> {
        self.built
            .lock()
            .await
            .iter()
            .filter(|(key, ..)| key.room_id == room_id && key.focus == Focus::Live)
            .map(|(key, ..)| key.show_hidden)
            .collect()
    }

    /// The timeline of a room and focus if one is built, without building
    /// one: some foci ask the homeserver when they are built.
    pub(super) async fn built(&self, room_id: &str, focus: &Focus) -> Option<Arc<SdkTimeline>> {
        self.built
            .lock()
            .await
            .iter()
            .find(|(key, ..)| key.room_id.as_str() == room_id && &key.focus == focus)
            .map(|(_, timeline, _)| timeline.clone())
    }

    /// The system is short of memory: lets go of the timelines no screen
    /// can be showing ([`LastUse::may_go_under_pressure`]) and nothing
    /// holds. Never for the app merely being hidden: its rooms would then
    /// open cold, and a stream opened again in place would show every row
    /// anew. The subscriptions are set with the timelines locked, as when
    /// one is built, so that none built meanwhile loses its own.
    pub(super) async fn release_under_pressure(&self, subscriptions: &dyn Subscriptions) {
        let now = now_ms();
        let mut built = self.built.lock().await;
        let before = built.len();
        built.retain(|(_, timeline, used)| {
            Arc::strong_count(timeline) > 1 || !used.lock().unwrap().may_go_under_pressure(now)
        });
        if built.len() != before {
            self.update_room_subscriptions(&built, subscriptions).await;
        }
    }

    /// Subscribes to `rooms` at once, before each gets its timeline. Every
    /// new subscription ends the sync request that waits for news and starts
    /// another, so subscribing room by room costs a request for each.
    pub(super) async fn expect_rooms(
        &self,
        rooms: Vec<OwnedRoomId>,
        subscriptions: &dyn Subscriptions,
    ) {
        let built = self.built.lock().await;
        *self.expected.lock().unwrap() = rooms;
        self.update_room_subscriptions(&built, subscriptions).await;
    }

    /// The room gets no timeline after all: its subscription goes with the
    /// next change of the set.
    pub(super) fn expect_no_more(&self, room_id: &RoomId) {
        self.expected.lock().unwrap().retain(|room| room != room_id);
    }

    /// Subscribes to `rooms` as well, in place of those of the last call,
    /// for a sync in the background (`brief`): their newest messages come
    /// whole, not the last one only.
    #[cfg(not(target_family = "wasm"))]
    pub(super) async fn subscribe_also(
        &self,
        rooms: Vec<OwnedRoomId>,
        subscriptions: &dyn Subscriptions,
    ) {
        let built = self.built.lock().await;
        *self.also.lock().unwrap() = rooms;
        self.update_room_subscriptions(&built, subscriptions).await;
    }

    /// The app is in front: those subscriptions go with the next change of
    /// the set. Not at once, which would end the sync request under way.
    pub(super) fn subscribe_also_no_more(&self) {
        self.also.lock().unwrap().clear();
    }

    /// Replaces the room subscriptions with the rooms that still have a built
    /// timeline, those about to get one, and those of a brief sync.
    async fn update_room_subscriptions(
        &self,
        built: &VecDeque<Built>,
        subscriptions: &dyn Subscriptions,
    ) {
        let expected = self.expected.lock().unwrap().clone();
        let also = self.also.lock().unwrap().clone();
        let mut rooms: Vec<&RoomId> = built
            .iter()
            .map(|(key, ..)| &*key.room_id)
            .chain(expected.iter().chain(&also).map(|room| &**room))
            .collect();
        rooms.sort();
        rooms.dedup();
        subscriptions.set(&rooms).await;
    }

    /// Keeps a timeline just built for `key`, unless another caller built
    /// one meanwhile that suits `show_hidden` as asked (theirs is the one
    /// kept), lets go of the least recently used ones past [`KEPT`] that
    /// nothing holds, and subscribes to the rooms that have one.
    async fn keep_built(
        &self,
        key: Key,
        timeline: Arc<SdkTimeline>,
        show_hidden: Option<bool>,
        subscriptions: &dyn Subscriptions,
    ) -> (Arc<SdkTimeline>, Arc<Mutex<LastUse>>) {
        let mut built = self.built.lock().await;
        if let Some(found) = find_built(&mut built, &key.room_id, &key.focus, show_hidden) {
            return found;
        }
        let used = Arc::new(Mutex::new(LastUse::now()));
        self.expect_no_more(&key.room_id);
        built.push_back((key, timeline.clone(), used.clone()));
        // Drop the least recently used timelines nothing holds any more.
        let mut excess = built.len().saturating_sub(KEPT);
        let mut index = 0;
        while excess > 0 && index < built.len() {
            if Arc::strong_count(&built[index].1) == 1 {
                built.remove(index);
                excess -= 1;
            } else {
                index += 1;
            }
        }
        // A built timeline is a subscribed room: without the subscription the
        // SDK has only lazily loaded members, and Element Call ignores call
        // members it has no room membership for. The call replaces the whole
        // set, so it names every room that still has a timeline.
        self.update_room_subscriptions(&built, subscriptions).await;
        (timeline, used)
    }

    /// The rooms that have a built live timeline.
    pub(super) async fn live_rooms(&self) -> Vec<OwnedRoomId> {
        let mut rooms: Vec<_> = self
            .built
            .lock()
            .await
            .iter()
            .filter(|(key, ..)| key.focus == Focus::Live)
            .map(|(key, ..)| key.room_id.clone())
            .collect();
        rooms.sort();
        rooms.dedup();
        rooms
    }

    /// Keeps what a local echo shows; a later call for the same echo
    /// replaces it (an edit, an upload that finished).
    pub(super) fn remember(&self, txn_id: &str, content: Value) {
        let mut sent = self.sent.lock().unwrap();
        sent.retain(|(id, _)| id != txn_id);
        if sent.len() >= REMEMBERED {
            sent.pop_front();
        }
        sent.push_back((txn_id.to_owned(), content));
    }

    /// Keeps the content of an edit the send queue holds, in place of an
    /// earlier one of the same message. `known_before`: the edits of the
    /// message known here now.
    pub(super) fn queue_edit(
        &self,
        target: EditTarget,
        request: Option<String>,
        content: Value,
        known_before: HashSet<String>,
    ) {
        let mut edits = self.queued_edits.lock().unwrap();
        let mut known_before = known_before;
        let mut earlier_contents = Vec::new();
        if let Some(at) = edits.iter().position(|edit| edit.target == target)
            && let Some(replaced) = edits.remove(at)
        {
            known_before.extend(replaced.known_before);
            earlier_contents = replaced.earlier_contents;
            if replaced.content != content {
                earlier_contents.push(replaced.content);
            }
        }
        if edits.len() >= REMEMBERED {
            edits.pop_front();
        }
        if let EditTarget::Event(event_id) = &target {
            let _ = self.queued_changed.send(event_id.clone());
        }
        edits.push_back(QueuedEdit {
            target,
            request,
            content,
            failed: false,
            saved_at: now_ms(),
            known_before,
            earlier_contents,
        });
    }

    /// Notes that the message sent with this transaction ID has this event
    /// ID: an edit kept for it by its transaction ID is kept by its event
    /// ID from now on. Returns whether an edit sent with this transaction ID
    /// is kept.
    pub(super) fn message_sent(&self, txn_id: &str, event_id: &str) -> bool {
        let mut edits = self.queued_edits.lock().unwrap();
        for edit in edits.iter_mut() {
            if edit.target == EditTarget::Sent(txn_id.to_owned()) {
                edit.target = EditTarget::Event(event_id.to_owned());
                let _ = self.queued_changed.send(event_id.to_owned());
            }
        }
        edits
            .iter()
            .any(|edit| edit.request.as_deref() == Some(txn_id))
    }

    /// Notes whether the homeserver refused the edit sent with this
    /// transaction ID for good.
    pub(super) fn queued_edit_failed(&self, request: &str, failed: bool) {
        for edit in self.queued_edits.lock().unwrap().iter_mut() {
            if edit.request.as_deref() == Some(request) {
                edit.failed = failed;
                if let EditTarget::Event(event_id) = &edit.target {
                    let _ = self.queued_changed.send(event_id.clone());
                }
            }
        }
    }

    /// The transaction ID of the edit of this event the send queue holds.
    fn queued_request(&self, event_id: Option<&EventId>) -> Option<String> {
        let target = EditTarget::Event(event_id?.to_string());
        let edits = self.queued_edits.lock().unwrap();
        edits
            .iter()
            .rfind(|edit| edit.target == target)?
            .request
            .clone()
    }

    /// The content of the queued edit of the account's own message, by its
    /// event ID or the transaction ID it was sent with, while it is what
    /// the message says: none of `known` came since it was saved, but for
    /// earlier edits of this device's. One that came is this edit back from
    /// the homeserver or a newer one, and the edit is not used. `forget`:
    /// the caller shows what came instead (a timeline whose item has the
    /// homeserver's edit), and the edit is forgotten. Others only pass it
    /// by: the event cache has the edit back before the timeline does, and
    /// forgetting it then would show the message as it was until then.
    pub(super) fn queued_content(
        &self,
        event_id: Option<&str>,
        transaction_id: Option<&str>,
        known: &[KnownEdit],
        forget: bool,
    ) -> Option<Value> {
        let mut edits = self.queued_edits.lock().unwrap();
        let position = |target: EditTarget| edits.iter().rposition(|edit| edit.target == target);
        let at = event_id
            .and_then(|id| position(EditTarget::Event(id.to_owned())))
            .or_else(|| {
                transaction_id.and_then(|txn| position(EditTarget::Sent(txn.to_owned())))
            })?;
        let superseded = {
            let edit = &edits[at];
            known.iter().any(|(id, ts, content)| {
                if edit.known_before.contains(id) {
                    return false;
                }
                match content {
                    Some(content) if *content == edit.content => true,
                    Some(content) if edit.earlier_contents.contains(content) => false,
                    _ => ts.is_none_or(|ts| ts.saturating_add(CLOCK_SLACK_MS) >= edit.saved_at),
                }
            })
        };
        if superseded {
            if forget {
                edits.remove(at);
            }
            return None;
        }
        let edit = &edits[at];
        (!edit.failed).then(|| edit.content.clone())
    }

    /// Forgets the edit of this message that the queue did not take.
    pub(super) fn forget_queued_edit(&self, target: &EditTarget) {
        self.queued_edits
            .lock()
            .unwrap()
            .retain(|edit| edit.target != *target);
    }

    /// The edit of this message the queue holds, as kept here.
    fn queued_edit_of(&self, target: &EditTarget) -> Option<QueuedEdit> {
        self.queued_edits
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|edit| edit.target == *target)
            .cloned()
    }

    /// Keeps again an edit taken back by `forget_queued_edit`.
    fn restore_queued_edit(&self, edit: QueuedEdit) {
        let mut edits = self.queued_edits.lock().unwrap();
        edits.retain(|kept| kept.target != edit.target);
        edits.push_back(edit);
    }

    /// Forgets the content remembered for this transaction ID.
    fn forget_sent(&self, txn_id: &str) {
        self.sent.lock().unwrap().retain(|(id, _)| id != txn_id);
    }

    /// Forgets the edit sent with this transaction ID: the queue dropped it,
    /// or it is known here as the homeserver has it.
    pub(super) fn drop_queued_edit(&self, request: &str) {
        self.queued_edits.lock().unwrap().retain(|edit| {
            let dropped = edit.request.as_deref() == Some(request);
            if dropped && let EditTarget::Event(event_id) = &edit.target {
                let _ = self.queued_changed.send(event_id.clone());
            }
            !dropped
        });
    }

    /// The content of an edit of the account's own message that the send
    /// queue holds, or held while the message was on its way, while it is
    /// what the message says (see [`QueuedEdit`]): what the item shows. The
    /// SDK shows such an edit on its own item, but the JSON this backend
    /// shows comes from the homeserver, and the message would say what it
    /// said before until the edit comes back. Not one the homeserver
    /// refused for good: the message then shows what others see.
    /// `newest`: the newest edit the event cache holds of it, where newer
    /// than the item's.
    fn queued_edit(&self, item: &EventTimelineItem, newest: Option<&Newest>) -> Option<Value> {
        if !item.is_own() || item.edit_send_state().is_some_and(gave_up) {
            return None;
        }
        let mut known: Vec<KnownEdit> = Vec::new();
        if let Some(id) = latest_edit_id(item) {
            let content = item
                .latest_edit_json()
                .and_then(raw_value)
                .and_then(|edit| edit.pointer("/content/m.new_content").cloned());
            known.push((id.to_string(), latest_edit_ts(item), content));
        }
        if let Some(newest) = newest {
            known.push((
                newest.edit_id.to_string(),
                Some(newest.ts),
                Some(newest.content.clone()),
            ));
        }
        self.queued_content(
            item.event_id().map(|id| id.as_str()),
            item.sent_transaction_id().map(|txn| txn.as_str()),
            &known,
            true,
        )
    }

    fn keep_handle(&self, room_id: &RoomId, handle: &matrix_sdk::send_queue::SendHandle) {
        let mut handles = self.handles.lock().unwrap();
        if handles.len() >= REMEMBERED {
            handles.pop_front();
        }
        handles.push_back((room_id.to_owned(), handle.clone()));
    }

    fn handle(&self, room_id: &str, txn_id: &str) -> Option<matrix_sdk::send_queue::SendHandle> {
        self.handles
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|(room, handle)| {
                room.as_str() == room_id && handle.transaction_id().as_str() == txn_id
            })
            .map(|(_, handle)| handle.clone())
    }

    /// Waits for the turn with a transaction ID in a room.
    async fn turn(&self, room_id: &RoomId, txn_id: &OwnedTransactionId) -> Turn {
        let key = (room_id.to_owned(), txn_id.clone());
        let lock = self
            .admitting
            .lock()
            .unwrap()
            .entry(key.clone())
            .or_default()
            .clone();
        let guard = lock.clone().lock_owned().await;
        Turn {
            key,
            lock,
            guard: Some(guard),
            admitting: self.admitting.clone(),
        }
    }

    /// The media type a local echo gives a file or thumbnail at this
    /// address.
    pub(super) fn local_media_type(&self, uri: &str) -> Option<String> {
        self.sent
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find_map(|(_, content)| {
                let info = content.get("info");
                if content.get("url").and_then(Value::as_str) == Some(uri) {
                    info?.get("mimetype")?.as_str().map(str::to_owned)
                } else if info?.get("thumbnail_url").and_then(Value::as_str) == Some(uri) {
                    info?
                        .pointer("/thumbnail_info/mimetype")?
                        .as_str()
                        .map(str::to_owned)
                } else {
                    None
                }
            })
    }

    pub(super) fn sent_content(&self, txn_id: &str) -> Option<Value> {
        self.sent
            .lock()
            .unwrap()
            .iter()
            .find(|(id, _)| id == txn_id)
            .map(|(_, c)| c.clone())
    }
}

/// The timeline built for a room and focus, made the most recently used.
fn find_built(
    built: &mut VecDeque<Built>,
    room_id: &RoomId,
    focus: &Focus,
    show_hidden: Option<bool>,
) -> Option<(Arc<SdkTimeline>, Arc<Mutex<LastUse>>)> {
    let found = built.iter().position(|(key, ..)| {
        key.room_id == room_id
            && &key.focus == focus
            && show_hidden.is_none_or(|hidden| key.show_hidden == hidden)
    })?;
    // Most recently used last.
    let entry = built.remove(found).expect("index was just found");
    let found = (entry.1.clone(), entry.2.clone());
    found.1.lock().unwrap().at = now_ms();
    built.push_back(entry);
    Some(found)
}

/// Reaction groups in the order they are shown: the most given first, and
/// equal counts in the order they reached that count. That is the order of
/// sorting by count again, keeping ties in place, after each reaction in the
/// order they were sent, so it is the same wherever and whenever the
/// reactions are shown.
fn shown_order(groups: Vec<ReactionGroup>) -> Vec<ReactionGroup> {
    let mut given: Vec<(u64, usize)> = groups
        .iter()
        .enumerate()
        .flat_map(|(group, g)| g.senders.iter().map(move |sender| (sender.ts, group)))
        .collect();
    // A stable sort: reactions sent at the same moment keep their order.
    given.sort_by_key(|(ts, _)| *ts);
    let mut counts = vec![0usize; groups.len()];
    let mut order: Vec<usize> = Vec::with_capacity(groups.len());
    for (_, group) in given {
        counts[group] += 1;
        if !order.contains(&group) {
            order.push(group);
        }
        order.sort_by_key(|group| std::cmp::Reverse(counts[*group]));
    }
    let mut groups: Vec<Option<ReactionGroup>> = groups.into_iter().map(Some).collect();
    order
        .into_iter()
        .filter_map(|group| groups[group].take())
        .collect()
}

pub(super) fn event_id(event_id: &str) -> Result<OwnedEventId> {
    EventId::parse(event_id).map_err(|e| BackendError::bad_request(format!("event ID: {e}")))
}

/// Whether the homeserver refused a read, so that the same one is again.
pub(super) fn refused_for_good(error: &BackendError) -> bool {
    error.matrix.is_some() && !crate::error::passes(error)
}

/// Whether what a read the page made on its own cleared stays cleared: also
/// where the homeserver refuses it, or the room would show unread again with
/// each message the user sees there.
fn stands(written: &Result<()>) -> bool {
    written.as_ref().err().is_none_or(refused_for_good)
}

/// The events the timeline has an item for, oldest first.
async fn shown_event_ids(timeline: &SdkTimeline) -> Vec<OwnedEventId> {
    timeline
        .items()
        .await
        .iter()
        .filter_map(|item| Some(item.as_event()?.event_id()?.to_owned()))
        .collect()
}

/// Where a read the page makes on its own stops, `shown` being the events
/// the timeline has an item for, oldest first, and `latest` the newest event
/// of the timeline, with or without an item: at the event the user has
/// `seen`, or, when no item comes after it, at `latest`, since what comes
/// after it then has no item the user could look at (a reaction, an edit, an
/// event the timeline leaves out). `None` when `seen` has no item.
fn read_target(
    shown: &[OwnedEventId],
    latest: Option<OwnedEventId>,
    seen: &EventId,
) -> Option<OwnedEventId> {
    let index = shown.iter().position(|id| id == seen)?;
    if index + 1 == shown.len() {
        Some(latest.unwrap_or_else(|| seen.to_owned()))
    } else {
        Some(seen.to_owned())
    }
}

fn lower_first(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        Some(first) => first.to_lowercase().chain(chars).collect(),
        None => String::new(),
    }
}

fn user_ref(user_id: &str, profile: &TimelineDetails<Profile>) -> Option<UserRef> {
    match profile {
        TimelineDetails::Ready(profile) => Some(UserRef {
            user_id: user_id.to_owned(),
            display_name: profile.display_name.clone(),
            avatar_url: profile.avatar_url.as_ref().map(|u| u.to_string()),
        }),
        _ => None,
    }
}

/// What a timeline marks in its events: what names the user or matches a
/// keyword, by the rules and the account's display name. When either
/// changes, the timeline marks its events again.
struct Marks {
    rules: Arc<super::unread::Rules>,
    room_id: OwnedRoomId,
    user_id: OwnedUserId,
    name: Option<String>,
    /// The room's power levels, for who may end a poll someone else made;
    /// `None` while they are not known.
    power: Option<Arc<matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels>>,
}

impl PartialEq for Marks {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.rules, &other.rules)
            && self.name == other.name
            // By what they say about ending polls: power levels looked up
            // again after a sync that carried them are mostly the same.
            && same_poll_enders(self.power.as_deref(), other.power.as_deref())
    }
}

/// Whether two sets of power levels let the same users end polls of others.
fn same_poll_enders(
    a: Option<&matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels>,
    b: Option<&matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels>,
) -> bool {
    use matrix_sdk::ruma::events::TimelineEventType;
    match (a, b) {
        (Some(a), Some(b)) => {
            a.users == b.users
                && a.users_default == b.users_default
                && a.redact == b.redact
                && a.events_default == b.events_default
                && a.events.get(&TimelineEventType::RoomRedaction)
                    == b.events.get(&TimelineEventType::RoomRedaction)
                && a.rules.privileged_creators == b.rules.privileged_creators
        }
        (None, None) => true,
        _ => false,
    }
}

impl Marks {
    /// Whether a user may end a poll someone else made: MSC3381 lets
    /// whoever may remove the poll end it.
    fn may_end_polls_of_others(&self, user_id: &UserId) -> bool {
        self.power
            .as_ref()
            .is_some_and(|power| power.user_can_redact_event_of_other(user_id))
    }

    /// What names the user in an event that shows `content`, the content of
    /// its latest edit if it has one: read as a message of its own, it names
    /// the user in what it says now.
    fn matched(&self, item: &EventTimelineItem, content: &Value) -> Option<Matched> {
        let event_type = item
            .original_json()
            .and_then(|raw| raw.get_field::<String>("type").ok().flatten())?;
        let me = super::matching::Me {
            user_id: &self.user_id,
            display_name: self.name.as_deref(),
        };
        let traits = super::matching::traits(&event_type, content, None, &me, &self.rules)?;
        super::matching::matched(&self.rules, &self.room_id, item.sender().as_str(), &traits)
    }
}

/// The raw content the event shows: that of its latest edit if it has one.
fn shown_content(item: &EventTimelineItem) -> Option<Value> {
    if let Some(edit) = item.latest_edit_json().and_then(raw_value)
        && let Some(new_content) = super::mentions::replacement_of(&edit)
    {
        return Some(new_content.clone());
    }
    item.original_json()
        .and_then(raw_value)?
        .get("content")
        .cloned()
}

/// What edited messages said before their latest edit, by event ID: the
/// latest edit it was looked up for, the contents, oldest first, and the
/// earlier edits they came from. A timeline opened at an event also keeps,
/// in `newest`, the newest edit the room's event cache holds of each of its
/// messages where that is newer than the one the SDK gave the item (a
/// homeserver that bundles no edit with the events it gives).
#[derive(Default)]
struct Earlier {
    versions: HashMap<OwnedEventId, (OwnedEventId, Vec<Json>, Vec<OwnedEventId>)>,
    newest: HashMap<OwnedEventId, Option<Newest>>,
}

/// The newest edit of a message the room's event cache holds: its event
/// ID, when it was sent, and the new content.
#[derive(Clone)]
struct Newest {
    edit_id: OwnedEventId,
    ts: u64,
    content: Value,
}

impl Earlier {
    fn new() -> Self {
        Self::default()
    }

    /// The newest edit of the message the event cache holds, if newer than
    /// the one the SDK gave the item.
    fn newest_of(&self, item: &EventTimelineItem) -> Option<&Newest> {
        self.newest.get(item.event_id()?)?.as_ref()
    }
}

impl std::ops::Deref for Earlier {
    type Target = HashMap<OwnedEventId, (OwnedEventId, Vec<Json>, Vec<OwnedEventId>)>;
    fn deref(&self) -> &Self::Target {
        &self.versions
    }
}

impl std::ops::DerefMut for Earlier {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.versions
    }
}

/// The latest edit of an item as the SDK gave it, or the newer one the
/// event cache holds (see [`Earlier`]).
fn effective_edit_id(item: &EventTimelineItem, earlier: &Earlier) -> Option<OwnedEventId> {
    earlier
        .newest_of(item)
        .map(|newest| newest.edit_id.clone())
        .or_else(|| latest_edit_id(item))
}

/// When the latest edit the SDK gave an item was sent.
fn latest_edit_ts(item: &EventTimelineItem) -> Option<u64> {
    item.latest_edit_json()?
        .get_field::<u64>("origin_server_ts")
        .ok()
        .flatten()
}

/// The event ID of the latest edit of a message.
fn latest_edit_id(item: &EventTimelineItem) -> Option<OwnedEventId> {
    item.latest_edit_json()?
        .get_field::<OwnedEventId>("event_id")
        .ok()
        .flatten()
}

/// The event a redaction in the room's event cache removes.
use crate::util::redacted_by;

/// The events a change of the event cache's list adds or replaces.
fn cache_diff_events(diff: &VectorDiff<TimelineEvent>) -> Vec<&TimelineEvent> {
    match diff {
        VectorDiff::Append { values } | VectorDiff::Reset { values } => values.iter().collect(),
        VectorDiff::PushFront { value }
        | VectorDiff::PushBack { value }
        | VectorDiff::Insert { value, .. }
        | VectorDiff::Set { value, .. } => vec![value],
        _ => Vec::new(),
    }
}

/// The messages whose earlier versions include one of `redacted`, or every
/// message with earlier edits when the changes were missed (`None`).
fn earlier_naming(earlier: &Earlier, redacted: Option<&HashSet<String>>) -> HashSet<OwnedEventId> {
    earlier
        .iter()
        .filter(|(_, (_, _, edits))| match redacted {
            Some(redacted) => edits.iter().any(|edit| redacted.contains(edit.as_str())),
            None => !edits.is_empty(),
        })
        .map(|(event_id, _)| event_id.clone())
        .collect()
}

/// What a message said before its latest edit, as `look_up_earlier` found.
fn previous_contents(item: &EventTimelineItem, earlier: &Earlier) -> Vec<Json> {
    let (Some(event_id), Some(edit_id)) = (item.event_id(), effective_edit_id(item, earlier))
    else {
        return Vec::new();
    };
    earlier
        .get(event_id)
        .filter(|(seen, _, _)| *seen == edit_id)
        .map(|(_, contents, _)| contents.clone())
        .unwrap_or_default()
}

/// Finds what the edited messages among the items said before their latest
/// edit: the original content, and the earlier edits by the same sender
/// that the room's event cache holds. A message is looked up once for each
/// latest edit it gets. With `newest_too` (a timeline opened at an event,
/// whose items the SDK built from what the homeserver gave, with no edit
/// where it bundled none), every message is looked up once, and its newest
/// edit in the event cache is kept when the SDK did not give the item that
/// one. Returns the messages whose rows change.
async fn look_up_earlier(
    room: &matrix_sdk::Room,
    items: &eyeball_im::Vector<Arc<SdkItem>>,
    earlier: &mut Earlier,
    recheck: &HashSet<OwnedEventId>,
    newest_too: bool,
) -> HashSet<OwnedEventId> {
    let mut looked_up = HashSet::new();
    let mut cache = None;
    for event in items.iter().filter_map(|item| item.as_event()) {
        let Some(event_id) = event.event_id() else {
            continue;
        };
        let sdk_edit = latest_edit_id(event);
        let rechecked = recheck.contains(event_id);
        if newest_too
            && (rechecked
                || !earlier.newest.contains_key(event_id)
                || earlier.newest.get(event_id).is_some_and(|newest| {
                    newest
                        .as_ref()
                        .is_some_and(|newest| Some(&newest.edit_id) == sdk_edit.as_ref())
                }))
        {
            if cache.is_none() {
                cache = Some(crate::util::room_event_cache(room).await);
            }
            let found = match &cache {
                Some(Some((cache, _))) => newest_held(cache, event).await,
                _ => None,
            };
            let before = earlier
                .newest
                .get(event_id)
                .and_then(|newest| newest.as_ref().map(|newest| newest.edit_id.clone()));
            let newer = found.filter(|found| {
                Some(&found.edit_id) != sdk_edit.as_ref()
                    && latest_edit_ts(event).is_none_or(|ts| found.ts > ts)
            });
            if newer.as_ref().map(|newest| &newest.edit_id) != before.as_ref() {
                looked_up.insert(event_id.to_owned());
            }
            earlier.newest.insert(event_id.to_owned(), newer);
        }
        let Some(edit_id) = effective_edit_id(event, earlier) else {
            continue;
        };
        if earlier
            .get(event_id)
            .is_some_and(|(seen, _, _)| *seen == edit_id)
            && !rechecked
        {
            continue;
        }
        if cache.is_none() {
            cache = Some(crate::util::room_event_cache(room).await);
        }
        // Without an event cache only the original is known, and it is
        // still what the message said first.
        let relations = match &cache {
            Some(Some((cache, _))) => cache
                .find_event_relations(event_id, Some(vec![RelationType::Replacement]))
                .await
                .unwrap_or_default(),
            _ => Vec::new(),
        };
        let original = event.original_json().and_then(raw_value);
        let mut edits: Vec<(u64, OwnedEventId, Value)> = relations
            .iter()
            .filter_map(|edit| valid_edit(event, edit))
            .filter(|edit| edit["event_id"] != edit_id.as_str())
            .filter_map(|edit| {
                let ts = edit["origin_server_ts"].as_u64()?;
                let id = OwnedEventId::try_from(edit["event_id"].as_str()?).ok()?;
                Some((ts, id, super::mentions::replacement_of(&edit)?.clone()))
            })
            .collect();
        edits.sort_by_key(|(ts, _, _)| *ts);
        let original = original.and_then(|original| original.get("content").cloned());
        let (ids, edits): (Vec<_>, Vec<_>) = edits
            .into_iter()
            .map(|(_, id, content)| (id, content))
            .unzip();
        let contents = original.into_iter().chain(edits).collect();
        earlier.insert(event_id.to_owned(), (edit_id, contents, ids));
        looked_up.insert(event_id.to_owned());
    }
    // Messages that left the timeline are forgotten, now and then.
    if earlier.len() + earlier.newest.len() > 2 * items.len() + 64 {
        let shown: HashSet<OwnedEventId> = items
            .iter()
            .filter_map(|item| Some(item.as_event()?.event_id()?.to_owned()))
            .collect();
        earlier.retain(|event_id, _| shown.contains(event_id));
        earlier
            .newest
            .retain(|event_id, _| shown.contains(event_id));
    }
    looked_up
}

/// An edit of `event` the room's event cache holds, as JSON, if it counts by
/// the rules the SDK keeps for the edits it gives itself; one deleted since has
/// no new content left.
fn valid_edit(event: &EventTimelineItem, edit: &TimelineEvent) -> Option<Value> {
    matrix_sdk::check_validity_of_replacement_events(
        event.original_json()?,
        event.encryption_info(),
        edit.raw(),
        edit.encryption_info().map(|info| &**info),
    )
    .ok()?;
    raw_value(edit.raw()).filter(|edit| super::mentions::replacement_of(edit).is_some())
}

/// The newest valid edit of `event` the room's event cache holds.
async fn newest_held(
    cache: &matrix_sdk::event_cache::RoomEventCache,
    event: &EventTimelineItem,
) -> Option<Newest> {
    let event_id = event.event_id()?;
    let relations = cache
        .find_event_relations(event_id, Some(vec![RelationType::Replacement]))
        .await
        .unwrap_or_default();
    relations
        .iter()
        .filter_map(|edit| valid_edit(event, edit))
        .filter_map(|edit| {
            Some(Newest {
                edit_id: OwnedEventId::try_from(edit["event_id"].as_str()?).ok()?,
                ts: edit["origin_server_ts"].as_u64()?,
                content: super::mentions::replacement_of(&edit)?.clone(),
            })
        })
        .max_by_key(|newest| newest.ts)
}

/// The events a change of the room's event cache brings that edit another:
/// the events they edit.
fn edited_by(diffs: &[VectorDiff<TimelineEvent>]) -> HashSet<OwnedEventId> {
    diffs
        .iter()
        .flat_map(cache_diff_events)
        .filter_map(|event| raw_value(event.raw()))
        .filter(|raw| raw.pointer("/content/m.relates_to/rel_type") == Some(&json!("m.replace")))
        .filter_map(|raw| {
            OwnedEventId::try_from(raw.pointer("/content/m.relates_to/event_id")?.as_str()?).ok()
        })
        .collect()
}

/// Whose poll it is, and whose ends close it.
struct PollViewer<'a> {
    /// The account the poll is shown to.
    me: &'a UserId,
    /// The account made the poll.
    own: bool,
    /// Whether an end counts.
    may_end: &'a dyn Fn(&PollEnding) -> bool,
}

/// A poll as it shows to `viewer`: ended by the earliest end that counts.
///
/// A poll whose votes are undisclosed shows none of them while it is open,
/// but for the account's own, and once it ended only how many chose each
/// answer: the page is never sent what it must not show.
fn poll(state: &matrix_sdk_ui::timeline::PollState, viewer: &PollViewer<'_>) -> PollState {
    let mut ending = state.ending_by(viewer.may_end);
    let mut results = state.results_until(ending.as_ref().map(|ending| ending.timestamp));
    // Unknown kinds keep their votes to themselves, as MSC3381 says.
    let mut undisclosed = !matches!(results.kind, PollKind::Disclosed);
    // An end of ours the homeserver doesn't have yet may fail and be
    // canceled, and the poll is open for everyone else meanwhile: one whose
    // votes are undisclosed is closed, and shows them, only by an end the
    // homeserver has. It can't be changed once any end that counts is there.
    let any_ending = ending.is_some();
    if undisclosed
        && ending
            .as_ref()
            .is_some_and(|ending| ending.event_id.is_none())
    {
        ending = state.ending_by(|ending| ending.event_id.is_some() && (viewer.may_end)(ending));
        results = state.results_until(ending.as_ref().map(|ending| ending.timestamp));
        undisclosed = !matches!(results.kind, PollKind::Disclosed);
    }
    let ended = ending.is_some();
    let no_votes = Vec::new();
    let voters_of = |answer_id: &str| results.votes.get(answer_id).unwrap_or(&no_votes);
    let own_answers: Vec<String> = results
        .answers
        .iter()
        .filter(|answer| voters_of(&answer.id).iter().any(|voter| voter == viewer.me))
        .map(|answer| answer.id.clone())
        .collect();
    let voter_count = results
        .votes
        .values()
        .flatten()
        .collect::<std::collections::HashSet<_>>()
        .len();
    let unreadable = state.unreadable_count();
    let complete = state.references() == PollReferences::Complete;
    // Whoever made a poll may change it until the first vote (MSC3381): every
    // vote known, none of them unreadable.
    let editable = viewer.own && !any_ending && voter_count == 0 && unreadable == 0 && complete;
    let hidden = undisclosed && !ended;
    PollState {
        question: results.question,
        kind: if undisclosed {
            "undisclosed"
        } else {
            "disclosed"
        }
        .to_owned(),
        max_selections: clamp_u32(results.max_selections),
        votes: if hidden {
            Vec::new()
        } else {
            results
                .answers
                .iter()
                .map(|answer| {
                    let voters = voters_of(&answer.id);
                    PollVotes {
                        answer_id: answer.id.clone(),
                        count: clamp_u32(voters.len() as u64),
                        voters: if undisclosed {
                            Vec::new()
                        } else {
                            voters.iter().map(|u| u.to_string()).collect()
                        },
                    }
                })
                .collect()
        },
        voter_count: if hidden {
            0
        } else {
            clamp_u32(voter_count as u64)
        },
        unreadable: if hidden {
            0
        } else {
            clamp_u32(unreadable as u64)
        },
        incomplete: state.references() == PollReferences::Incomplete,
        editable,
        own_answers,
        answers: results
            .answers
            .into_iter()
            .map(|a| PollAnswer {
                id: a.id,
                text: a.text,
            })
            .collect(),
        end_ts: results.end_time.map(|ts| ts.0.into()),
        ended_by: ending.as_ref().map(|ending| ending.sender.to_string()),
        end_event_id: ending.and_then(|ending| ending.event_id.map(|id| id.to_string())),
        has_been_edited: results.has_been_edited,
    }
}

/// What the server's copy of an event says beside its content.
#[derive(Default)]
struct Unsigned {
    prev_content: Option<Value>,
    redaction_reason: Option<String>,
}

/// The reply a thread message falls back to for clients without threads, by
/// v1.9.3's rule: the newest sent event that is in the thread `root` and that
/// the timeline shows (a message, a sticker, a poll, or one that cannot be
/// decrypted). Not a reaction or an edit, not an event the timeline hides (a
/// type it does not know, a live location), and deliberately not a removed
/// reply: an old client would quote a hole. v1.9.3 skipped those too, since a
/// redaction takes the thread relation with it.
async fn thread_fallback(timeline: &SdkTimeline, root: &str) -> Option<String> {
    timeline
        .items()
        .await
        .iter()
        .rev()
        .filter_map(|item| item.as_event())
        .find(|event| {
            event.event_id().is_some()
                && event.content().as_msglike().is_some_and(|msg| {
                    matches!(
                        msg.kind,
                        MsgLikeKind::Message(_)
                            | MsgLikeKind::Sticker(_)
                            | MsgLikeKind::Poll(_)
                            | MsgLikeKind::UnableToDecrypt(_)
                    ) && thread_of(msg.thread_root.as_deref(), event).as_deref() == Some(root)
                })
        })
        .and_then(|event| event.event_id().map(ToString::to_string))
}

/// The thread an event is in. The SDK gives none for an event it cannot
/// decrypt, but an encrypted event carries its relation in the clear, where
/// v1.9.3 read it.
fn thread_of(typed: Option<&EventId>, event: &EventTimelineItem) -> Option<String> {
    typed.map(ToString::to_string).or_else(|| {
        event
            .original_json()
            .and_then(raw_value)
            .and_then(|json| cleartext_thread(&json))
    })
}

/// The thread root in an event's cleartext relation.
/// Whether an event's reply is only the fallback of a thread message for
/// clients without threads, which no reply line shows (as v1.9.3 showed
/// none).
fn falls_back(item: &EventTimelineItem) -> bool {
    let Some(raw) = item.original_json().and_then(raw_value) else {
        return false;
    };
    super::matching::in_thread(&raw["content"])
}

/// The event a reply line of `item` shows that the timeline does not hold.
fn reply_target(item: &EventTimelineItem) -> Option<OwnedEventId> {
    let reply = item.content().as_msglike()?.in_reply_to.as_ref()?;
    (!matches!(reply.event, TimelineDetails::Ready(_)) && !falls_back(item))
        .then(|| reply.event_id.clone())
}

fn cleartext_thread(event: &Value) -> Option<String> {
    let relation = event.get("content")?.get("m.relates_to")?;
    (relation.get("rel_type")?.as_str()? == "m.thread")
        .then(|| relation.get("event_id")?.as_str().map(str::to_owned))
        .flatten()
}

/// Whether the user may edit the event. The SDK leaves notices out, but the
/// spec lets a sender replace any of their messages, and a notice sent with
/// `/notice` is the user's own text like any other.
fn editable(item: &EventTimelineItem) -> bool {
    item.is_editable()
        || (item.is_own()
            && item
                .content()
                .as_message()
                .is_some_and(|m| matches!(m.msgtype(), MessageType::Notice(_))))
}

fn unsigned(item: &EventTimelineItem) -> Unsigned {
    let Some(event) = item.original_json().and_then(raw_value) else {
        return Unsigned::default();
    };
    Unsigned {
        prev_content: event.pointer("/unsigned/prev_content").cloned(),
        redaction_reason: event
            .pointer("/unsigned/redacted_because/content/reason")
            .and_then(Value::as_str)
            .map(str::to_owned),
    }
}

/// Whether an event is a vote in a poll, sent by someone other than `me`.
fn others_vote(event: &Value, me: &UserId) -> bool {
    matches!(
        event.get("type").and_then(Value::as_str),
        Some("org.matrix.msc3381.poll.response" | "m.poll.response")
    ) && event.get("sender").and_then(Value::as_str) != Some(me.as_str())
}

/// The event a poll's end ends, from its content.
fn poll_end_target(event_type: &str, content: Option<&Value>) -> Option<String> {
    if !matches!(event_type, "org.matrix.msc3381.poll.end" | "m.poll.end") {
        return None;
    }
    let relation = content?.get("m.relates_to")?;
    if relation.get("rel_type")?.as_str()? != "m.reference" {
        return None;
    }
    Some(relation.get("event_id")?.as_str()?.to_owned())
}

/// What an event shows. `raw` is its content as JSON when the SDK kept it;
/// without it the typed content is serialized, which loses unknown fields.
/// `viewer` tells whose poll it is and whose ends close it, if it is one.
fn body(
    content: &TimelineItemContent,
    raw: Option<Value>,
    unsigned: Unsigned,
    viewer: &PollViewer<'_>,
) -> EventBody {
    let event_type = content.event_type_str().unwrap_or_default();
    let raw_or = |typed: Option<Value>| raw.clone().or(typed).unwrap_or(Value::Null);
    match content {
        TimelineItemContent::MsgLike(MsgLikeContent { kind, .. }) => match kind {
            MsgLikeKind::Message(message) => EventBody::Message {
                event_type,
                content: raw_or(
                    serde_json::to_value(RoomMessageEventContent::new(message.msgtype().clone()))
                        .ok(),
                ),
            },
            MsgLikeKind::Sticker(sticker) => EventBody::Sticker {
                event_type,
                content: raw_or(serde_json::to_value(sticker.content()).ok()),
            },
            MsgLikeKind::Poll(state) => EventBody::Poll {
                event_type,
                content: raw_or(None),
                poll: poll(state, viewer),
            },
            MsgLikeKind::Redacted => EventBody::Redacted {
                reason: unsigned.redaction_reason,
            },
            MsgLikeKind::UnableToDecrypt(_) => EventBody::Utd {
                cause: content
                    .as_unable_to_decrypt()
                    .and_then(|utd| utd.utd_cause())
                    .map(|cause| lower_first(&format!("{cause:?}")))
                    .unwrap_or_else(|| "unknown".to_owned()),
            },
            MsgLikeKind::Other(other) => {
                let event_type = other.event_type().to_string();
                match poll_end_target(&event_type, raw.as_ref()) {
                    Some(poll_event_id) => EventBody::PollEnd {
                        event_type,
                        content: raw_or(None),
                        poll_event_id,
                    },
                    None => EventBody::Other {
                        event_type,
                        content: raw_or(None),
                    },
                }
            }
            MsgLikeKind::LiveLocation(_) => EventBody::Other {
                event_type,
                content: raw_or(None),
            },
        },
        TimelineItemContent::MembershipChange(change) => EventBody::Membership {
            user_id: change.user_id().to_string(),
            change: change
                .change()
                .map(|c| lower_first(&format!("{c:?}")))
                .unwrap_or_else(|| "none".to_owned()),
            content: raw_or(None),
            prev_content: unsigned.prev_content,
        },
        TimelineItemContent::ProfileChange(change) => EventBody::Profile {
            user_id: change.user_id().to_string(),
            display_name: change.displayname_change().map(|c| Change {
                old: c.old.clone(),
                new: c.new.clone(),
            }),
            avatar_url: change.avatar_url_change().map(|c| Change {
                old: c.old.as_ref().map(|u| u.to_string()),
                new: c.new.as_ref().map(|u| u.to_string()),
            }),
        },
        TimelineItemContent::OtherState(state) => EventBody::State {
            event_type,
            state_key: state.state_key().to_owned(),
            content: raw_or(None),
            prev_content: unsigned.prev_content,
        },
        TimelineItemContent::FailedToParseMessageLike { error, .. }
        | TimelineItemContent::FailedToParseState { error, .. } => EventBody::FailedToParse {
            event_type,
            error: error.to_string(),
        },
        TimelineItemContent::CallInvite => EventBody::CallInvite,
        TimelineItemContent::RtcNotification { declined_by, .. } => EventBody::RtcNotification {
            declined_by: declined_by.iter().map(|u| u.to_string()).collect(),
        },
    }
}

fn embedded(
    details: &TimelineDetails<Box<matrix_sdk_ui::timeline::EmbeddedEvent>>,
    me: &UserId,
) -> Embedded {
    match details {
        TimelineDetails::Ready(event) => Embedded::Ready {
            event: Box::new(EventSummary {
                event_id: match &event.identifier {
                    TimelineEventItemId::EventId(id) => Some(id.to_string()),
                    TimelineEventItemId::TransactionId(_) => None,
                },
                sender: event.sender.to_string(),
                sender_profile: user_ref(event.sender.as_str(), &event.sender_profile),
                ts: event.timestamp.0.into(),
                // The raw content only for what the SDK shows no content of,
                // such as a poll's end, and for a poll, whose question the
                // line shows as v1.9.3 did: the typed content of a message
                // holds its latest edit. Whether someone else may end the
                // poll is not known here.
                body: body(
                    &event.content,
                    matches!(
                        &event.content,
                        TimelineItemContent::MsgLike(MsgLikeContent {
                            kind: MsgLikeKind::Other(_) | MsgLikeKind::Poll(_),
                            ..
                        })
                    )
                    .then(|| {
                        event
                            .original_json
                            .as_ref()
                            .and_then(raw_value)?
                            .get("content")
                            .cloned()
                    })
                    .flatten(),
                    Unsigned::default(),
                    &PollViewer {
                        me,
                        own: event.sender == me,
                        may_end: &|ending| ending.sender == event.sender,
                    },
                ),
                local: matches!(event.identifier, TimelineEventItemId::TransactionId(_)),
                failed: false,
                shield: None,
            }),
        },
        TimelineDetails::Pending => Embedded::Loading,
        TimelineDetails::Unavailable | TimelineDetails::Error(_) => Embedded::Unavailable,
    }
}

/// The poll an event changes, if it is a poll's edit.
fn poll_edit_target(event_type: &str, content: &Value) -> Option<OwnedEventId> {
    if !matches!(event_type, "org.matrix.msc3381.poll.start" | "m.poll.start") {
        return None;
    }
    let relation = content.get("m.relates_to")?;
    if relation.get("rel_type")?.as_str()? != "m.replace" {
        return None;
    }
    EventId::parse(relation.get("event_id")?.as_str()?).ok()
}

/// Why a poll may no longer be changed, if it may not.
fn poll_edit_refusal(poll: &PollState) -> Option<&'static str> {
    if poll.editable {
        None
    } else if poll.end_ts.is_some() {
        Some("This poll has ended, so it can no longer be changed.")
    } else if poll.incomplete {
        Some("Couldn’t load all the votes. You can’t edit this poll right now.")
    } else {
        Some("Someone may have voted in this poll, so it can no longer be changed.")
    }
}

/// When a poll's references may be loaded from the homeserver.
#[derive(Clone, Copy)]
enum LoadOn {
    /// The timeline shows the poll.
    Shown,
    /// Room keys arrived.
    Keys,
    /// The timeline is subscribed to: a timeline kept built while nobody
    /// followed it missed the keys that arrived meanwhile.
    Subscribed,
}

/// Whether to load a poll's references, `Some(again)`, and whether again:
/// those of a poll that hasn't had them read, and again those of a poll
/// with some that couldn't be decrypted, when keys arrive and when the
/// timeline is subscribed to.
fn references_to_load(references: PollReferences, unreadable: usize, on: LoadOn) -> Option<bool> {
    let not_loaded = references == PollReferences::NotLoaded;
    match on {
        LoadOn::Shown => not_loaded.then_some(false),
        LoadOn::Keys => (unreadable > 0).then_some(true),
        LoadOn::Subscribed if not_loaded => Some(false),
        LoadOn::Subscribed => (unreadable > 0).then_some(true),
    }
}

/// How many senders nothing is known of are read one by one.
const STRANGERS_ALONE: usize = 5;

/// The senders in a timeline who may have joined and left without this client
/// having heard of it. Member lists are asked for without those who left (see
/// `matrix_sdk::Room::departed_listed`), and beside what they wrote their name
/// is to stand all the same.
#[derive(Default)]
struct Strangers {
    /// Looked for already, once in a stream.
    sought: HashSet<OwnedUserId>,
    /// To look for.
    waiting: Vec<OwnedUserId>,
}

impl Strangers {
    /// Takes in the senders of `items` that have no name.
    fn note(&mut self, room: &matrix_sdk::Room, items: &mut dyn Iterator<Item = &Arc<SdkItem>>) {
        // Before a list came that lacks them, every newcomer is without a name:
        // the rows are looked at again once it has.
        if !room.departed_listed() || !room.departed_may_be_missing() {
            return;
        }
        for event in items.filter_map(|item| item.as_event()) {
            let known = matches!(
                event.sender_profile(),
                TimelineDetails::Ready(profile) if profile.display_name.is_some()
            );
            if known || self.sought.contains(event.sender()) {
                continue;
            }
            self.sought.insert(event.sender().to_owned());
            self.waiting.push(event.sender().to_owned());
        }
    }
}

/// The items a change of the timeline adds or replaces.
fn diff_values<T>(diff: &VectorDiff<T>) -> Box<dyn Iterator<Item = &T> + '_> {
    match diff {
        VectorDiff::Append { values } | VectorDiff::Reset { values } => Box::new(values.iter()),
        VectorDiff::PushFront { value }
        | VectorDiff::PushBack { value }
        | VectorDiff::Insert { value, .. }
        | VectorDiff::Set { value, .. } => Box::new(std::iter::once(value)),
        VectorDiff::Clear
        | VectorDiff::PopFront
        | VectorDiff::PopBack
        | VectorDiff::Remove { .. }
        | VectorDiff::Truncate { .. } => Box::new(std::iter::empty()),
    }
}

/// The end that counts of a poll, by these marks; `None` for an item that is
/// no poll.
fn poll_ending(timelines: &Timelines, item: &SdkItem, marks: &Marks) -> Option<Option<PollEnding>> {
    let event = item.as_event()?;
    let state = event.content().as_poll()?;
    Some(state.ending_by(|ending| timelines.end_counts(ending, event.sender(), marks)))
}

fn shield(item: &EventTimelineItem) -> Option<Shield> {
    use TimelineEventShieldStateCode as Code;
    let code = match item.get_shield(false) {
        TimelineEventShieldState::None => return Some(Shield::None),
        TimelineEventShieldState::Red { code } | TimelineEventShieldState::Grey { code } => code,
    };
    Some(match code {
        Code::SentInClear => Shield::SentInClear,
        Code::UnknownDevice | Code::UnsignedDevice => Shield::Unsigned,
        Code::UnverifiedIdentity => Shield::Unverified,
        Code::AuthenticityNotGuaranteed | Code::VerificationViolation | Code::MismatchedSender => {
            Shield::Insecure
        }
    })
}

impl Active {
    fn event_item(
        &self,
        id: &str,
        item: &EventTimelineItem,
        marks: &Marks,
        earlier: &Earlier,
    ) -> EventItem {
        let txn_id = item.transaction_id().map(|t| t.to_string());
        // An edit still on its way shows at once. A local echo has no JSON
        // of its own; what was sent is remembered.
        let newest = earlier.newest_of(item);
        let queued = self.timelines.queued_edit(item, newest);
        let edited_here = queued.is_some() || newest.is_some();
        let raw = queued
            .or_else(|| newest.map(|newest| newest.content.clone()))
            .or_else(|| shown_content(item))
            .or_else(|| {
                txn_id
                    .as_deref()
                    .and_then(|txn| self.timelines.sent_content(txn))
            });
        let content = item.content();
        let msg_like = content.as_msglike();
        // Read once, and only for an item that quotes another.
        let ignored_users = std::cell::OnceCell::new();
        let ignored = || {
            ignored_users
                .get_or_init(|| super::replies::ignored_now(&self.client))
                .as_slice()
        };

        let waits = &self.queue_gate.waits;
        let send_state = match item.send_state() {
            Some(state) => Some(super::send_queue::shown_state(
                state,
                item.local_created_at()
                    .unwrap_or_else(|| item.timestamp())
                    .0
                    .into(),
                item.transaction_id(),
                &waits.of(&marks.room_id),
            )),
            // An edit that failed for good holds the room's queue as a
            // message does, and needs the user too.
            None => item
                .edit_send_state()
                .filter(|state| gave_up(state))
                .map(|state| {
                    let request = self.timelines.queued_request(item.event_id());
                    super::send_queue::shown_state(
                        state,
                        0,
                        request.as_deref().map(Into::into),
                        &waits.of(&marks.room_id),
                    )
                }),
        };

        EventItem {
            id: id.to_owned(),
            event_id: item.event_id().map(|e| e.to_string()),
            txn_id,
            sender: item.sender().to_string(),
            sender_profile: user_ref(item.sender().as_str(), item.sender_profile()),
            key_forwarder: item.forwarder().map(|forwarder| {
                item.forwarder_profile()
                    .and_then(|profile| user_ref(forwarder.as_str(), profile))
                    .unwrap_or_else(|| UserRef {
                        user_id: forwarder.to_string(),
                        display_name: None,
                        avatar_url: None,
                    })
            }),
            sender_name_ambiguous: matches!(
                item.sender_profile(),
                TimelineDetails::Ready(profile) if profile.display_name_ambiguous
            ),
            ts: item.timestamp().0.into(),
            is_own: item.is_own(),
            editable: editable(item),
            edited: edited_here || content.as_message().is_some_and(|m| m.is_edited()),
            previous_contents: previous_contents(item, earlier),
            can_reply: item.can_be_replied_to(),
            highlighted: item.is_highlighted(),
            matched: if item.is_own() {
                None
            } else {
                raw.as_ref()
                    .and_then(|content| marks.matched(item, content))
            },
            send_state,
            body: body(
                content,
                raw,
                unsigned(item),
                &PollViewer {
                    me: &self.user_id,
                    own: item.is_own(),
                    may_end: &|ending| self.timelines.end_counts(ending, item.sender(), marks),
                },
            ),
            reactions: shown_order(
                item.reactions()
                    .iter()
                    .map(|(key, senders)| ReactionGroup {
                        key: key.clone(),
                        senders: senders
                            .iter()
                            .map(|(user_id, info)| ReactionSender {
                                user_id: user_id.to_string(),
                                ts: info.timestamp.0.into(),
                                pending: info.send_state.is_some(),
                            })
                            .collect(),
                        shortcode: senders.values().find_map(|info| info.shortcode.clone()),
                    })
                    .collect(),
            ),
            receipts: item
                .read_receipts()
                .iter()
                .map(|(user_id, receipt)| Receipt {
                    user_id: user_id.to_string(),
                    ts: receipt.ts.map(|ts| ts.0.into()),
                })
                .collect(),
            in_reply_to: msg_like
                .and_then(|m| m.in_reply_to.as_ref())
                .filter(|_| !falls_back(item))
                .map(|reply| InReplyTo {
                    event_id: reply.event_id.to_string(),
                    event: super::replies::unless_ignored(
                        match &reply.event {
                            // The timeline's own copy of the event.
                            details @ TimelineDetails::Ready(_) => embedded(details, &self.user_id),
                            // Else the account's (see `replies`).
                            _ => self
                                .timelines
                                .replies
                                .shown(&marks.room_id, &reply.event_id),
                        },
                        ignored(),
                    ),
                }),
            thread_root: msg_like
                .and_then(|m| m.thread_root.as_ref())
                .map(|id| id.to_string()),
            // The SDK keeps the summary of a thread whose replies were all
            // redacted, with no replies; the UI shows none for it.
            thread_summary: msg_like
                .and_then(|m| m.thread_summary.as_ref())
                .filter(|summary| summary.num_replies > 0)
                .map(|summary| ThreadSummary {
                    count: summary.num_replies,
                    latest: super::replies::unless_ignored(
                        embedded(&summary.latest_event, &self.user_id),
                        ignored(),
                    ),
                }),
            shield: shield(item),
            // Set by the stream, which knows the gaps: see `item`.
            gap_before: false,
            gap_after: false,
        }
    }

    /// What an item marks by these marks, as `event_item` gives it.
    fn mark(&self, item: &SdkItem, marks: &Marks) -> Option<Matched> {
        let event = item.as_event().filter(|event| !event.is_own())?;
        let content = shown_content(event).or_else(|| {
            event
                .transaction_id()
                .and_then(|txn| self.timelines.sent_content(txn.as_str()))
        })?;
        marks.matched(event, &content)
    }

    fn item(&self, item: &SdkItem, marks: &Marks, earlier: &Earlier, gaps: &Gaps) -> TimelineItem {
        let id = item.unique_id().0.clone();
        match item.kind() {
            TimelineItemKind::Event(event) => {
                let mut shown = self.event_item(&id, event, marks, earlier);
                (shown.gap_before, shown.gap_after) = gaps.around(&id);
                TimelineItem::Event(Box::new(shown))
            }
            TimelineItemKind::Virtual(v) => TimelineItem::Virtual {
                id,
                v: match v {
                    VirtualTimelineItem::DateDivider(ts) => {
                        VirtualItem::DateDivider { ts: ts.0.into() }
                    }
                    VirtualTimelineItem::ReadMarker => VirtualItem::ReadMarker,
                    VirtualTimelineItem::TimelineStart => VirtualItem::TimelineStart,
                },
            },
        }
    }

    fn list_op(
        &self,
        diff: VectorDiff<Arc<SdkItem>>,
        marks: &Marks,
        earlier: &Earlier,
        gaps: &Gaps,
    ) -> ListOp<TimelineItem> {
        match diff {
            VectorDiff::Append { values } => ListOp::Append {
                values: values
                    .iter()
                    .map(|i| self.item(i, marks, earlier, gaps))
                    .collect(),
            },
            VectorDiff::Clear => ListOp::Clear,
            VectorDiff::PushFront { value } => ListOp::PushFront {
                value: self.item(&value, marks, earlier, gaps),
            },
            VectorDiff::PushBack { value } => ListOp::PushBack {
                value: self.item(&value, marks, earlier, gaps),
            },
            VectorDiff::PopFront => ListOp::PopFront,
            VectorDiff::PopBack => ListOp::PopBack,
            VectorDiff::Insert { index, value } => ListOp::Insert {
                index: clamp_u32(index),
                value: self.item(&value, marks, earlier, gaps),
            },
            VectorDiff::Set { index, value } => ListOp::Set {
                index: clamp_u32(index),
                value: self.item(&value, marks, earlier, gaps),
            },
            VectorDiff::Remove { index } => ListOp::Remove {
                index: clamp_u32(index),
            },
            VectorDiff::Truncate { length } => ListOp::Truncate {
                length: clamp_u32(length),
            },
            VectorDiff::Reset { values } => ListOp::Reset {
                values: values
                    .iter()
                    .map(|i| self.item(i, marks, earlier, gaps))
                    .collect(),
            },
        }
    }

    /// The timeline for a room and focus, built on first use and kept for
    /// the commands and reopenings that follow. Commands and timeline
    /// streams must name the exact variant. Background room subscriptions
    /// can reuse either variant: both keep the same room in sync.
    pub(super) async fn timeline(
        &self,
        room_id: &str,
        focus: &Focus,
        show_hidden: Option<bool>,
    ) -> Result<Arc<SdkTimeline>> {
        Ok(self.timeline_used(room_id, focus, show_hidden).await?.0)
    }

    /// [`Self::timeline`], with when it was last used, for a stream to
    /// record when and how it ends.
    async fn timeline_used(
        &self,
        room_id: &str,
        focus: &Focus,
        show_hidden: Option<bool>,
    ) -> Result<(Arc<SdkTimeline>, Arc<Mutex<LastUse>>)> {
        let room_id = Self::room_id(room_id)?;
        let find = |built: &mut VecDeque<Built>| find_built(built, &room_id, focus, show_hidden);
        if let Some(found) = find(&mut *self.timelines.built.lock().await) {
            return Ok(found);
        }
        // A room shown from a sync response's room infos may still lack its
        // events from that response: a new live timeline is built once no
        // response is half taken in, so that it starts from them and nothing
        // is read (or marked read) from a history missing them. Waited for
        // with the cache unlocked, which others read meanwhile. A thread's or
        // an event's timeline reads its history from the homeserver, and
        // waiting there lost a new thread's root on Tuwunel.
        if matches!(focus, Focus::Live) {
            drop(self.client.hold_applied_sync().await);
        }
        if let Some(found) = find(&mut *self.timelines.built.lock().await) {
            return Ok(found);
        }

        let room = self
            .client
            .get_room(&room_id)
            .ok_or_else(|| BackendError::not_found(format!("no room {room_id}")))?;
        let show_hidden_asked = show_hidden;
        let show_hidden = show_hidden.unwrap_or(false);
        let sdk_focus = match focus {
            Focus::Live => TimelineFocus::Live {
                hide_threaded_events: true,
            },
            Focus::Event { event_id: target } => TimelineFocus::Event {
                target: event_id(target)?,
                num_context_events: 50,
                thread_mode: TimelineEventFocusThreadMode::Automatic {
                    hide_threaded_events: true,
                },
            },
            Focus::Thread { root_id } => TimelineFocus::Thread {
                thread_id: event_id(root_id)?,
            },
            Focus::Pinned => TimelineFocus::PinnedEvents,
        };
        // The SDK starts its item counter over for every timeline. A command
        // with an item ID from a dropped timeline must never hit another row.
        let instance = self.timelines.numbers.next();
        let mut builder = TimelineBuilder::new(&room)
            .with_focus(sdk_focus)
            .with_internal_id_prefix(format!("{instance}:"))
            .track_read_marker_and_receipts(TimelineReadReceiptTracking::AllEvents);
        if show_hidden {
            builder = builder.event_filter(|_, _| true);
        }
        // Built with the timelines unlocked: an event's timeline asks the
        // homeserver, which can take minutes on a bad connection, and every
        // other room's timeline would wait for it.
        let timeline = Arc::new(builder.build().await.context("opening the timeline")?);

        let key = Key {
            room_id: room_id.clone(),
            focus: focus.clone(),
            show_hidden,
        };
        Ok(self
            .timelines
            .keep_built(key, timeline, show_hidden_asked, &*self.sync)
            .await)
    }

    /// The item a command names, by the `id` the stream gave it.
    async fn find(&self, timeline: &SdkTimeline, item_id: &str) -> Result<EventTimelineItem> {
        timeline
            .items()
            .await
            .iter()
            .rev()
            .find(|item| item.unique_id().0 == item_id)
            .and_then(|item| item.as_event().cloned())
            .ok_or_else(|| BackendError::not_found("no such item in the timeline"))
    }

    /// Loads those of `senders` of whom nothing is known here: their name is in
    /// no newer list. One by one, or where they are many with everyone who left.
    /// Shown names follow the member list.
    async fn name_strangers(&self, room: &matrix_sdk::Room, senders: Vec<OwnedUserId>) {
        let mut unknown = Vec::new();
        for sender in senders {
            if matches!(room.get_member_no_sync(&sender).await, Ok(None)) {
                unknown.push(sender);
            }
        }
        if unknown.len() <= STRANGERS_ALONE {
            for user in unknown {
                self.load_stranger(room, &user).await;
            }
            return;
        }
        let params = RoomParams {
            room_id: room.room_id().to_string(),
        };
        if let Err(error) = self.load_departed(params).await {
            tracing::debug!(room = %room.room_id(), ?error, "could not load who left");
        }
    }

    pub(super) async fn timeline_stream(
        self: &Arc<Self>,
        params: TimelineParams,
        emitter: &Emitter,
    ) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let (timeline, used) = self
            .timeline_used(&params.room_id, &params.focus, Some(params.show_hidden))
            .await?;
        // Dropped before `timeline`: see `StreamUse`.
        let _use = StreamUse {
            used,
            connection: emitter.connection(),
        };
        let mut rules = self.unread_rules.subscribe();
        let mut renamed = self.book.matcher.renamed();
        let mut refreshed = self.book.matcher.refreshed();
        rules.mark_unchanged();
        renamed.mark_unchanged();
        refreshed.mark_unchanged();
        let marks_now = || async {
            Marks {
                rules: self.rules(),
                room_id: room.room_id().to_owned(),
                user_id: self.user_id.clone(),
                name: self.book.matcher.name(&room).await,
                power: self.book.matcher.power(&room).await,
            }
        };
        let mut marks = marks_now().await;
        let mut earlier = Earlier::new();
        // A timeline opened at an event (or at the pins) holds what the
        // homeserver gave with each event, which may bundle no edit: the
        // newest one the room's event cache holds is shown instead.
        let newest_too = matches!(params.focus, Focus::Event { .. } | Focus::Pinned);
        // An earlier version deleted shows in the room's event cache, also
        // when the timeline has no item that changes with it (a timeline
        // focused on an event, an edit it never loaded): the messages that
        // listed it are looked up again. The stream listens before it reads
        // the versions, so that no deletion falls between the two.
        let cache = crate::util::room_event_cache(&room).await;
        let (cached, mut cache_updates) = match &cache {
            Some((cache, _)) => match cache.subscribe().await {
                Ok((events, updates)) => (events, Some(updates)),
                Err(_) => (Vec::new(), None),
            },
            None => (Vec::new(), None),
        };
        // The room's loaded events stay while any of its timelines is shown: a
        // sync with a gap keeps them and the gap between them and the new
        // events (`gapBefore`), instead of the SDK's unloading all but the
        // newest (a clear the UI would show as the history going and every row
        // coming again). The room is held for every focus, because a clear of
        // the room (when the ignored users change, or once it is let go after
        // one) also empties its pinned and event-focused timelines and loads
        // them again; held, those change in place.
        let _hold = match &cache {
            Some((cache, _)) => cache.hold().await.ok(),
            None => None,
        };
        // A thread shown keeps its loaded replies the same way, with the gaps
        // between them: a sync that skipped part of the room may have skipped
        // replies, and says nothing of them.
        let thread = match (&params.focus, self.client.event_cache()) {
            (Focus::Thread { root_id }, Some(event_cache)) => match EventId::parse(root_id) {
                Ok(root) => event_cache.thread(room.room_id(), &root).await.ok(),
                Err(_) => None,
            },
            _ => None,
        };
        let (_thread_hold, mut thread_updates) = match &thread {
            Some((thread, _)) => (
                thread.hold().await.ok(),
                thread.subscribe().await.ok().map(|(_, updates)| updates),
            ),
            None => (None, None),
        };
        // The live timeline and a thread mark their gaps, and fill the newest.
        let gapped = match (&params.focus, &cache, &thread) {
            (Focus::Live, Some((cache, _)), _) => Some(Gapped::Room(cache.clone())),
            (Focus::Thread { .. }, _, Some((thread, _))) => Some(Gapped::Thread(thread.clone())),
            _ => None,
        };
        // After a sync that skipped part of the room: what was deleted there,
        // and the counts and latest replies that the thread roots show.
        let catch_up = matches!(params.focus, Focus::Live)
            .then(|| CatchUp::start(&self.client, room.room_id(), Retry::new(self.reached())));
        let _showing = self.timelines.shown.show(room.room_id(), &params.focus);
        let mut gaps_changed = self.timelines.gaps_changed.subscribe();
        let mut queued_changed = self.timelines.queued_changed.subscribe();
        // What the room's queue does, which its unsent messages show.
        let mut queues = self.queue_gate.waits.follow();
        let mut queue = queues
            .borrow_and_update()
            .get(room.room_id())
            .cloned()
            .unwrap_or_default();
        let (mut items, mut diffs) = timeline.subscribe().await;
        let inner_gaps = || async {
            match &gapped {
                Some(gapped) => gapped.inner_gaps().await.unwrap_or_default(),
                None => Vec::new(),
            }
        };
        let mut filler = Filler::new(gapped.clone(), self.timelines.gaps_changed.clone());
        let inner = inner_gaps().await;
        filler.follow(&inner, || self.reached());
        let mut gaps = filler.marks(&items, &inner);
        // A poll's votes and ends that the timeline has not loaded are read
        // from the homeserver, as v1.9.3 read a poll's responses: see
        // `references_to_load`.
        let load_references = |items: &mut dyn Iterator<Item = &Arc<SdkItem>>, on: LoadOn| {
            for item in items {
                let Some(event) = item.as_event() else {
                    continue;
                };
                let (Some(poll_id), Some(state)) = (event.event_id(), event.content().as_poll())
                else {
                    continue;
                };
                if let Some(again) =
                    references_to_load(state.references(), state.unreadable_count(), on)
                {
                    let timeline = timeline.clone();
                    let poll_id = poll_id.to_owned();
                    matrix_sdk::executor::spawn(async move {
                        timeline.load_poll_references(&poll_id, again).await;
                    });
                }
            }
        };
        // The events reply lines show that the timeline does not hold are
        // the account's to resolve (see `replies`), the newest first; the
        // lines follow what it resolves.
        self.timelines.replies.know_deletions(&self.search);
        let mut resolved = self.timelines.replies.subscribe();
        let mut interest = self.timelines.replies.interest();
        let want_replies =
            |interest: &mut super::replies::Interest,
             values: &mut dyn Iterator<Item = &Arc<SdkItem>>| {
                self.timelines.replies.want(
                    interest,
                    &self.client,
                    &self.user_id,
                    room.room_id(),
                    values.filter_map(|item| reply_target(item.as_event()?)),
                );
            };
        let keys = self.client.encryption().room_keys_received_stream().await;
        let mut keys = std::pin::pin!(futures_util::stream::iter(keys).flatten());
        let mut ignore_changes = self.client.subscribe_to_ignore_user_list_changes();
        load_references(&mut items.iter(), LoadOn::Subscribed);
        want_replies(&mut interest, &mut items.iter());
        let mut strangers = Strangers::default();
        let mut listed = room.room_member_updates_sender.subscribe();
        strangers.note(&room, &mut items.iter());
        let mut naming = std::pin::pin!(OptionFuture::from(None));
        let mut naming_on = false;
        // What edited messages said before is looked up in the event cache
        // after the items are out, so that opening a room never waits for it;
        // the messages it finds are sent again.
        emitter.snap(
            &items
                .iter()
                .map(|item| self.item(item, &marks, &earlier, &gaps))
                .collect::<Vec<_>>(),
        );
        let looked_up =
            look_up_earlier(&room, &items, &mut earlier, &HashSet::new(), newest_too).await;
        self.send_earlier(emitter, &items, &looked_up, &marks, &earlier, &gaps);
        // A version the cache knew deleted as the stream started listening is
        // read again, whatever the lookup found.
        let deleted: HashSet<String> = cached
            .iter()
            .filter_map(|event| raw_value(event.raw()))
            .filter_map(|raw| redacted_by(&raw).map(str::to_owned))
            .collect();
        drop(cached);
        let recheck = if deleted.is_empty() {
            HashSet::new()
        } else {
            earlier_naming(&earlier, Some(&deleted))
        };
        if !recheck.is_empty() {
            let looked_up =
                look_up_earlier(&room, &items, &mut earlier, &recheck, newest_too).await;
            self.send_earlier(emitter, &items, &looked_up, &marks, &earlier, &gaps);
        }
        #[cfg(feature = "test-hooks")]
        crate::test_hooks::versions_read(room.room_id()).await;
        loop {
            if !naming_on && !strangers.waiting.is_empty() {
                let senders = std::mem::take(&mut strangers.waiting);
                // It goes on while the loop waits for something else.
                let (this, room) = (self.clone(), room.clone());
                let names = async move { this.name_strangers(&room, senders).await };
                naming.set(Some(in_own_task(Box::pin(names))).into());
                naming_on = true;
            }
            let changed = tokio::select! {
                Some(()) = naming.as_mut(), if naming_on => {
                    naming.set(None.into());
                    naming_on = false;
                    false
                }
                members = listed.recv() => {
                    use matrix_sdk_base::RoomMembersUpdate::FullReload;
                    if matches!(members, Ok(FullReload) | Err(RecvError::Lagged(_))) {
                        strangers.note(&room, &mut items.iter());
                    }
                    false
                }
                update = async {
                    match cache_updates.as_mut() {
                        Some(updates) => updates.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    let recheck = match update {
                        // A sync that skipped messages and brought none: no
                        // row changes, but the gap is there to fill.
                        Ok(RoomEventCacheUpdate::UpdateTimelineEvents(update))
                            if update.diffs.is_empty() =>
                        {
                            filler.follow(&inner_gaps().await, || self.reached());
                            if let Some(catch_up) = &catch_up {
                                catch_up.wake();
                            }
                            continue;
                        }
                        Ok(RoomEventCacheUpdate::UpdateTimelineEvents(update)) => {
                            if let Some(catch_up) = &catch_up
                                && matches!(update.origin, EventsOrigin::Sync)
                            {
                                catch_up.wake();
                            }
                            let redacted: HashSet<String> = update
                                .diffs
                                .iter()
                                .flat_map(cache_diff_events)
                                .filter_map(|event| raw_value(event.raw()))
                                .filter_map(|raw| redacted_by(&raw).map(str::to_owned))
                                .collect();
                            // An edit that came, from any device, is the
                            // newest of its message there.
                            let edited = if newest_too {
                                edited_by(&update.diffs)
                            } else {
                                HashSet::new()
                            };
                            if redacted.is_empty() && edited.is_empty() {
                                continue;
                            }
                            let mut recheck = earlier_naming(&earlier, Some(&redacted));
                            recheck.extend(edited);
                            recheck
                        }
                        Ok(_) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            let mut recheck = earlier_naming(&earlier, None);
                            recheck.extend(earlier.newest.keys().cloned());
                            recheck
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                            cache_updates = None;
                            continue;
                        }
                    };
                    if !recheck.is_empty() {
                        let looked_up = look_up_earlier(&room, &items, &mut earlier, &recheck, newest_too).await;
                        self.send_earlier(emitter, &items, &looked_up, &marks, &earlier, &gaps);
                    }
                    false
                }
                batch = diffs.next() => {
                    let Some(batch) = batch else {
                        return Ok(());
                    };
                    // A message replaced in the timeline may have lost an
                    // earlier edit, deleted since: it is looked up again.
                    let recheck: HashSet<OwnedEventId> = batch
                        .iter()
                        .filter_map(|diff| match diff {
                            VectorDiff::Set { value, .. } => {
                                Some(value.as_event()?.event_id()?.to_owned())
                            }
                            _ => None,
                        })
                        .filter(|event_id| {
                            earlier
                                .get(event_id)
                                .is_some_and(|(_, _, edits)| !edits.is_empty())
                        })
                        .collect();
                    // The items as the UI has them, to mark again when the
                    // rules or the name change.
                    for diff in &batch {
                        diff.clone().apply(&mut items);
                        load_references(&mut diff_values(diff), LoadOn::Shown);
                        want_replies(&mut interest, &mut diff_values(diff));
                        strangers.note(&room, &mut diff_values(diff));
                    }
                    // Lines no longer shown (removed rows, a target the
                    // timeline now holds) are let go; not while the timeline
                    // is cleared or reset, which shows its rows again at once.
                    let resets = batch
                        .iter()
                        .any(|diff| matches!(diff, VectorDiff::Clear | VectorDiff::Reset { .. }));
                    if !resets {
                        let shown: HashSet<OwnedEventId> = items
                            .iter()
                            .filter_map(|item| reply_target(item.as_event()?))
                            .collect();
                        self.timelines
                            .replies
                            .keep_only(&mut interest, room.room_id(), &shown);
                    }
                    // The gaps as the cache has them now, for the items as
                    // the batch leaves them; the items it does not carry whose
                    // mark changed are sent again.
                    let inner = inner_gaps().await;
                    filler.follow(&inner, || self.reached());
                    let now = filler.marks(&items, &inner);
                    let sent: HashSet<String> = batch
                        .iter()
                        .flat_map(diff_values)
                        .map(|item| item.unique_id().0.clone())
                        .collect();
                    let mut ops = batch
                        .into_iter()
                        .map(|diff| self.list_op(diff, &marks, &earlier, &now))
                        .collect::<Vec<_>>();
                    ops.extend(self.gap_marks(&items, &gaps, &now, &sent, &marks, &earlier));
                    gaps = now;
                    emitter.diff(&ops);
                    let looked_up = look_up_earlier(&room, &items, &mut earlier, &recheck, newest_too).await;
                    self.send_earlier(emitter, &items, &looked_up, &marks, &earlier, &gaps);
                    false
                }
                changed = queued_changed.recv() => {
                    // A queued edit kept or forgotten: its message reads
                    // again, in place.
                    let changed: HashSet<OwnedEventId> = match changed {
                        Ok(event_id) => {
                            OwnedEventId::try_from(event_id).into_iter().collect()
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => items
                            .iter()
                            .filter_map(|item| Some(item.as_event()?.event_id()?.to_owned()))
                            .collect(),
                        // Only with the account, which ends the stream.
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => return Ok(()),
                    };
                    self.send_earlier(emitter, &items, &changed, &marks, &earlier, &gaps);
                    false
                }
                Ok(()) = queues.changed() => {
                    let now = queues
                        .borrow_and_update()
                        .get(room.room_id())
                        .cloned()
                        .unwrap_or_default();
                    if now != queue {
                        queue = now;
                        let changed: Vec<ListOp<TimelineItem>> = items
                            .iter()
                            .enumerate()
                            .filter(|(_, item)| {
                                item.as_event()
                                    .and_then(|event| event.send_state())
                                    .is_some_and(|state| {
                                        !matches!(state, EventSendState::Sent { .. })
                                    })
                            })
                            .map(|(index, item)| ListOp::Set {
                                index: index as u32,
                                value: self.item(item, &marks, &earlier, &gaps),
                            })
                            .collect();
                        if !changed.is_empty() {
                            emitter.diff(&changed);
                        }
                    }
                    false
                }
                changed = gaps_changed.recv() => {
                    // A gap was filled without a row coming in: its mark moves
                    // or goes.
                    let ours = match changed {
                        Ok(room_id) => room_id == room.room_id(),
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => true,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => false,
                    };
                    if ours {
                        let now = filler.marks(&items, &inner_gaps().await);
                        let ops =
                            self.gap_marks(&items, &gaps, &now, &HashSet::new(), &marks, &earlier);
                        gaps = now;
                        if !ops.is_empty() {
                            emitter.diff(&ops);
                        }
                    }
                    false
                }
                update = async {
                    match thread_updates.as_mut() {
                        Some(updates) => updates.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    // A gap that came without a reply changes no row; those
                    // with one are marked with it, above.
                    let marks_only = match update {
                        Ok(ThreadEventCacheUpdate::UpdateTimelineEvents(update)) => {
                            update.diffs.is_empty()
                        }
                        Ok(_) => false,
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => true,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                            thread_updates = None;
                            false
                        }
                    };
                    if marks_only {
                        filler.follow(&inner_gaps().await, || self.reached());
                        let _ = self.timelines.gaps_changed.send(room.room_id().to_owned());
                    }
                    false
                }
                () = filler.taking_long() => {
                    // The gap that was left unmarked is not filled yet.
                    let _ = self.timelines.gaps_changed.send(room.room_id().to_owned());
                    false
                }
                Some(received) = keys.next() => {
                    let ours = match &received {
                        Ok(keys) => keys.iter().any(|key| key.room_id == room.room_id()),
                        // Some were missed: they may be ours.
                        Err(_) => true,
                    };
                    if ours {
                        load_references(&mut items.iter(), LoadOn::Keys);
                    }
                    false
                }
                received = resolved.recv() => {
                    // What the account resolved for this room's reply lines,
                    // all of them at once.
                    let mut targets = HashSet::new();
                    let mut all = false;
                    let mut take = |received| match received {
                        Ok((room_id, event_id)) if room_id == room.room_id() => {
                            targets.insert(event_id);
                        }
                        Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Closed) => {}
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => all = true,
                    };
                    take(received);
                    loop {
                        match resolved.try_recv() {
                            Ok(target) => take(Ok(target)),
                            Err(tokio::sync::broadcast::error::TryRecvError::Lagged(missed)) => {
                                take(Err(tokio::sync::broadcast::error::RecvError::Lagged(missed)))
                            }
                            Err(_) => break,
                        }
                    }
                    let changed: Vec<ListOp<TimelineItem>> = items
                        .iter()
                        .enumerate()
                        .filter(|(_, item)| {
                            item.as_event()
                                .and_then(reply_target)
                                .is_some_and(|target| all || targets.contains(&target))
                        })
                        .map(|(index, item)| ListOp::Set {
                            index: index as u32,
                            value: self.item(item, &marks, &earlier, &gaps),
                        })
                        .collect();
                    if !changed.is_empty() {
                        emitter.diff(&changed);
                    }
                    false
                }
                Some(_) = ignore_changes.next() => {
                    // The users the account ignores changed: what the items
                    // quote of theirs is hidden, or shown again.
                    let changed: Vec<ListOp<TimelineItem>> = items
                        .iter()
                        .enumerate()
                        .filter(|(_, item)| {
                            item.as_event()
                                .and_then(|event| event.content().as_msglike())
                                .is_some_and(|m| m.in_reply_to.is_some() || m.thread_summary.is_some())
                        })
                        .map(|(index, item)| ListOp::Set {
                            index: index as u32,
                            value: self.item(item, &marks, &earlier, &gaps),
                        })
                        .collect();
                    if !changed.is_empty() {
                        emitter.diff(&changed);
                    }
                    false
                }
                Ok(()) = rules.changed() => true,
                Ok(()) = renamed.changed() => true,
                Ok(()) = refreshed.changed() => true,
            };
            if !changed {
                continue;
            }
            let now = marks_now().await;
            if now != marks {
                // Only the items whose marks changed are sent again.
                let changed: Vec<ListOp<TimelineItem>> = items
                    .iter()
                    .enumerate()
                    .filter(|(_, item)| {
                        self.mark(item, &marks) != self.mark(item, &now)
                            || poll_ending(&self.timelines, item, &marks)
                                != poll_ending(&self.timelines, item, &now)
                    })
                    .map(|(index, item)| ListOp::Set {
                        index: index as u32,
                        value: self.item(item, &now, &earlier, &gaps),
                    })
                    .collect();
                marks = now;
                if !changed.is_empty() {
                    emitter.diff(&changed);
                }
            }
        }
    }

    /// The items whose gap mark differs between `was` and `now`, as `Set`s,
    /// but for those in `sent`, which carry theirs.
    fn gap_marks(
        &self,
        items: &eyeball_im::Vector<Arc<SdkItem>>,
        was: &Gaps,
        now: &Gaps,
        sent: &HashSet<String>,
        marks: &Marks,
        earlier: &Earlier,
    ) -> Vec<ListOp<TimelineItem>> {
        if was == now {
            return Vec::new();
        }
        items
            .iter()
            .enumerate()
            .filter(|(_, item)| {
                let id = &item.unique_id().0;
                was.around(id) != now.around(id) && !sent.contains(id)
            })
            .map(|(index, item)| ListOp::Set {
                index: index as u32,
                value: self.item(item, marks, earlier, now),
            })
            .collect()
    }

    /// Loads part of the messages missing before an item marked `gapBefore`,
    /// or after one marked `gapAfter`: see `timeline.fillGap`.
    pub(super) async fn fill_gap(&self, params: FillGapParams) -> Result<GapFilled> {
        let room = self.room(&params.room_id)?;
        // Only the live timeline and a thread mark gaps.
        let gapped = match &params.focus {
            Focus::Live => crate::util::room_event_cache(&room)
                .await
                .map(|(cache, handles)| (Gapped::Room(cache), handles)),
            Focus::Thread { root_id } => match self.client.event_cache() {
                Some(event_cache) => event_cache
                    .thread(room.room_id(), &event_id(root_id)?)
                    .await
                    .ok()
                    .map(|(thread, handles)| (Gapped::Thread(thread), handles)),
                None => None,
            },
            _ => return Ok(GapFilled { closed: true }),
        };
        let Some((gapped, _handles)) = gapped else {
            return Err(BackendError::not_found("the room has no event cache"));
        };
        let target = event_id(&params.event_id)?;
        let closed = fill_until_answered(
            &gapped,
            (!params.after).then_some(&*target),
            params.count,
            Retry::new(self.reached()),
            (&self.timelines.shown, &params.focus),
        )
        .await?;
        let _ = self.timelines.gaps_changed.send(room.room_id().to_owned());
        Ok(GapFilled { closed })
    }

    /// Sends again the items whose earlier versions were just looked up.
    fn send_earlier(
        &self,
        emitter: &Emitter,
        items: &eyeball_im::Vector<Arc<SdkItem>>,
        looked_up: &HashSet<OwnedEventId>,
        marks: &Marks,
        earlier: &Earlier,
        gaps: &Gaps,
    ) {
        if looked_up.is_empty() {
            return;
        }
        let ops: Vec<ListOp<TimelineItem>> = items
            .iter()
            .enumerate()
            .filter(|(_, item)| {
                item.as_event()
                    .and_then(|event| event.event_id())
                    .is_some_and(|event_id| looked_up.contains(event_id))
            })
            .map(|(index, item)| ListOp::Set {
                index: index as u32,
                value: self.item(item, marks, earlier, gaps),
            })
            .collect();
        if !ops.is_empty() {
            emitter.diff(&ops);
        }
    }

    pub(super) async fn paginate(&self, params: PaginateParams) -> Result<Paginated> {
        let timeline = self
            .timeline(&params.room_id, &params.focus, Some(params.show_hidden))
            .await?;
        // A page asked for because the newest events do not fill the view
        // comes first from the gap right above them, not from before the
        // oldest loaded event: see `fill_newest_gap`. A failure there does
        // not keep back the page, which may be on the device: the gap is
        // tried again by itself (`Filler`), or marked where it is.
        if matches!(params.focus, Focus::Live) && matches!(params.dir, Direction::Back) {
            let room = self.room(&params.room_id)?;
            if let Some((cache, _)) = crate::util::room_event_cache(&room).await {
                let filled = fill_newest_gap(
                    &Gapped::Room(cache),
                    usize::from(params.count),
                    &self.timelines.gaps_changed,
                )
                .await;
                if let Err(error) = filled {
                    tracing::debug!(
                        room = %params.room_id, %error.message,
                        "could not fill the newest gap before paging back"
                    );
                }
            }
        }
        // A connection that drops before the page comes is not the
        // homeserver's answer: the page is asked for again.
        let mut resends = crate::error::RESENDS.iter();
        let reached_end = loop {
            let asked = Instant::now();
            let paged = match params.dir {
                Direction::Back => timeline.paginate_backwards(params.count).await,
                Direction::Forward => timeline.paginate_forwards(params.count).await,
            };
            match paged {
                Err(error) if pagination_dropped(&error) => match resends.next() {
                    Some(pause) => {
                        let ran = Instant::now().saturating_duration_since(asked);
                        sleep(crate::error::resend_pause(*pause, ran)).await;
                    }
                    None => break Err(error),
                },
                paged => break paged,
            }
        }
        .context("loading more events")?;
        Ok(Paginated { reached_end })
    }

    /// Adds the relation a message sent to this timeline needs (a thread, a
    /// reply), unless the content has one.
    async fn relate(
        timeline: &SdkTimeline,
        focus: &Focus,
        reply_to: Option<&str>,
        object: &mut serde_json::Map<String, Value>,
    ) {
        if !object.contains_key("m.relates_to") {
            let relation = match focus {
                Focus::Thread { root_id } => {
                    // Clients without thread support show a thread reply as
                    // a reply to the thread's last message (see
                    // `thread_fallback`), or to the root when there is none.
                    let fallback = match reply_to {
                        Some(event_id) => event_id.to_owned(),
                        None => thread_fallback(timeline, root_id)
                            .await
                            .unwrap_or_else(|| root_id.clone()),
                    };
                    Some(json!({
                        "rel_type": "m.thread",
                        "event_id": root_id,
                        "is_falling_back": reply_to.is_none(),
                        "m.in_reply_to": { "event_id": fallback },
                    }))
                }
                _ => reply_to.map(|event_id| json!({ "m.in_reply_to": { "event_id": event_id } })),
            };
            if let Some(relation) = relation {
                object.insert("m.relates_to".to_owned(), relation);
            }
        }
    }

    /// Takes the turn with the transaction ID the caller chose, if it chose
    /// one, and tells whether the room's queue has the message under it
    /// already: one handed over again after a restart, or by a call still
    /// under way. A different message there under the ID is refused.
    async fn admit(
        &self,
        room: &matrix_sdk::Room,
        txn_id: Option<&str>,
        event_type: &str,
        msgtype: Option<&str>,
    ) -> Result<Admitted> {
        let Some(txn_id) = txn_id else {
            return Ok(Admitted::Queue(None));
        };
        let txn_id = OwnedTransactionId::from(txn_id);
        let turn = self.timelines.turn(room.room_id(), &txn_id).await;
        let store = self.client.state_store();
        let internal = |e: matrix_sdk::StoreError| {
            BackendError::internal(format!("reading the send queue: {e}"))
        };
        // The event type and `msgtype` of what is queued under the ID; none
        // for a request of another kind.
        let mut queued: Option<Option<(String, Option<String>)>> = store
            .load_send_queue_requests(room.room_id())
            .await
            .map_err(internal)?
            .into_iter()
            .find(|request| request.transaction_id == txn_id)
            .map(|request| match request.kind {
                QueuedRequestKind::Event { content, .. } => {
                    let (raw, event_type) = content.raw();
                    let msgtype = raw.get_field::<String>("msgtype").ok().flatten();
                    Some((event_type.to_owned(), msgtype))
                }
                _ => None,
            });
        if queued.is_none() {
            queued = store
                .load_dependent_queued_requests(room.room_id())
                .await
                .map_err(internal)?
                .into_iter()
                .find(|request| *request.own_transaction_id == *txn_id)
                .map(|request| match request.kind {
                    DependentQueuedRequestKind::FinishUpload { local_echo, .. } => Some((
                        "m.room.message".to_owned(),
                        Some(local_echo.msgtype().to_owned()),
                    )),
                    _ => None,
                });
        }
        match queued {
            None => Ok(Admitted::Queue(Some((txn_id, turn)))),
            // A text edited while it waits has other words: only its kind
            // tells it apart.
            Some(Some((queued_type, queued_msgtype)))
                if queued_type == event_type && queued_msgtype.as_deref() == msgtype =>
            {
                Ok(Admitted::Already(txn_id))
            }
            Some(_) => Err(BackendError::bad_request(
                "another message is queued under this transaction ID",
            )),
        }
    }

    pub(super) async fn send(&self, params: SendParams) -> Result<Sent> {
        self.queue_event(params).await.map(|(sent, _)| sent)
    }

    async fn queue_event(&self, params: SendParams) -> Result<(Sent, Option<SendHandle>)> {
        self.note_foreground();
        let timeline = self
            .timeline(&params.room_id, &params.focus, Some(params.show_hidden))
            .await?;
        let event_type = params
            .event_type
            .unwrap_or_else(|| "m.room.message".to_owned());
        // A change to a poll goes out only while nobody voted: the
        // homeserver is asked for its votes again first (MSC3381).
        if let Some(poll_id) = poll_edit_target(&event_type, &params.content) {
            self.check_poll_edit(&timeline, &poll_id).await?;
        }
        // The turn with the ID first, then the queue: always in this order.
        let chosen = match self
            .admit(
                timeline.room(),
                params.txn_id.as_deref(),
                &event_type,
                params.content.get("msgtype").and_then(Value::as_str),
            )
            .await?
        {
            Admitted::Queue(chosen) => chosen,
            Admitted::Already(txn_id) => return Ok((already(txn_id), None)),
        };
        let _queueing = self.queue_gate.queueing().await?;
        let mut content = params.content;
        let object = content
            .as_object_mut()
            .ok_or_else(|| BackendError::bad_request("the content must be an object"))?;
        Self::relate(&timeline, &params.focus, params.reply_to.as_deref(), object).await;

        let raw = Raw::from_json(serde_json::value::to_raw_value(&content).context("the content")?);
        let queue = timeline.room().send_queue();
        let mut sending = queue.send_raw(raw, event_type);
        if let Some((txn_id, _)) = &chosen {
            sending = sending.with_transaction_id(txn_id.clone());
        }
        let handle = sending
            .await
            .map_err(|e| BackendError::internal(format!("queueing the event: {e}")))?;
        let txn_id = handle.transaction_id().to_string();
        self.timelines
            .keep_handle(timeline.room().room_id(), &handle);
        self.timelines.remember(&txn_id, content);
        Ok((
            Sent {
                txn_id,
                already: false,
            },
            Some(handle),
        ))
    }

    pub(super) async fn send_confirmed(
        &self,
        params: SendConfirmedParams,
    ) -> Result<EventIdResult> {
        let room = self.room(&params.room_id)?;
        // Listen before enqueueing. Reactions, replacements and some raw
        // events have no standalone echo in a timeline.
        let (_, mut updates) =
            room.send_queue().subscribe().await.map_err(|error| {
                BackendError::internal(format!("reading the send queue: {error}"))
            })?;
        let (_, handle) = self
            .queue_event(SendParams {
                room_id: params.room_id,
                focus: Focus::Live,
                // Raw sends use the room queue and have no source timeline.
                show_hidden: false,
                content: params.content,
                event_type: Some(params.event_type),
                reply_to: None,
                txn_id: None,
            })
            .await?;
        let handle = handle.expect("a new transaction was queued");
        let txn = handle.transaction_id();
        loop {
            match updates.recv().await {
                Ok(RoomSendQueueUpdate::SentEvent {
                    transaction_id,
                    event_id,
                }) if transaction_id.as_str() == txn.as_str() => {
                    return Ok(EventIdResult {
                        event_id: event_id.to_string(),
                    });
                }
                Ok(RoomSendQueueUpdate::SendError {
                    transaction_id,
                    error,
                    ..
                }) if transaction_id.as_str() == txn.as_str() => {
                    // Leave the draft with the composer, and remove this
                    // failed attempt so retrying the draft sends it only once.
                    match handle.abort_unless_being_sent().await {
                        Ok(true) => return Err(crate::error::from_sdk(&error)),
                        Ok(false) => continue,
                        Err(cleanup) => {
                            return Err(BackendError::internal(format!(
                                "{}. Could not remove the failed event from the queue: {cleanup}",
                                crate::error::sdk_message(&error)
                            )));
                        }
                    }
                }
                Ok(RoomSendQueueUpdate::CancelledLocalEvent { transaction_id })
                    if transaction_id.as_str() == txn.as_str() =>
                {
                    return Err(BackendError::new(
                        ErrorCode::Cancelled,
                        "The queued event was canceled.",
                    ));
                }
                Ok(_) => {}
                Err(_) => {
                    return Err(BackendError::internal(
                        "Could not confirm the queued event's outcome.",
                    ));
                }
            }
        }
    }

    /// Refuses a change to a poll that ended or that someone may have voted
    /// in, every vote the homeserver has read again.
    async fn check_poll_edit(&self, timeline: &SdkTimeline, poll_id: &EventId) -> Result<()> {
        timeline.load_poll_references(poll_id, true).await;
        let item = timeline
            .item_by_event_id(poll_id)
            .await
            .ok_or_else(|| BackendError::not_found("no such poll in the timeline"))?;
        let state = item
            .content()
            .as_poll()
            .ok_or_else(|| BackendError::bad_request("the event is no poll"))?;
        let room = timeline.room();
        let marks = Marks {
            rules: self.rules(),
            room_id: room.room_id().to_owned(),
            user_id: self.user_id.clone(),
            name: self.book.matcher.name(room).await,
            power: self.book.matcher.power(room).await,
        };
        let shown = poll(
            state,
            &PollViewer {
                me: &self.user_id,
                own: item.is_own(),
                may_end: &|ending| self.timelines.end_counts(ending, item.sender(), &marks),
            },
        );
        match poll_edit_refusal(&shown) {
            Some(why) => Err(BackendError::new(ErrorCode::Conflict, why)),
            None => Ok(()),
        }
    }

    pub(super) async fn send_attachment(
        &self,
        params: SendAttachmentParams,
        data: Vec<u8>,
        thumbnail: Option<Vec<u8>>,
    ) -> Result<Sent> {
        self.note_foreground();
        let timeline = self
            .timeline(&params.room_id, &params.focus, Some(params.show_hidden))
            .await?;
        let mime_type: mime::Mime = params
            .mime_type
            .parse()
            .unwrap_or(mime::APPLICATION_OCTET_STREAM);
        let chosen = match self
            .admit(
                timeline.room(),
                params.txn_id.as_deref(),
                "m.room.message",
                Some(attachment_msgtype(&mime_type)),
            )
            .await?
        {
            Admitted::Queue(chosen) => chosen,
            Admitted::Already(txn_id) => return Ok(already(txn_id)),
        };
        let _queueing = self.queue_gate.queueing().await?;
        let mut content = params.content;
        let object = content
            .as_object_mut()
            .ok_or_else(|| BackendError::bad_request("the content must be an object"))?;
        Self::relate(&timeline, &params.focus, params.reply_to.as_deref(), object).await;
        let mut config =
            attachment_config(object, &params.filename, thumbnail.zip(params.thumbnail))?;
        if let Some((txn_id, _)) = &chosen {
            config = config.txn_id(txn_id.clone());
        }

        // The local echo's content, as the queue announces it, is kept before
        // the stream can show the echo.
        let queue = timeline.room().send_queue();
        let (_, mut updates) = queue
            .subscribe()
            .await
            .map_err(|e| BackendError::internal(format!("opening the send queue: {e}")))?;
        let handle = queue
            .send_attachment(params.filename, mime_type, data, config)
            .await
            .map_err(|e| match e {
                // The file is kept on this device until it is uploaded; the
                // UI then sends it without keeping it.
                matrix_sdk::send_queue::RoomSendQueueError::StorageError(e) => BackendError::new(
                    ErrorCode::Storage,
                    format!("this device could not keep the file: {e}"),
                ),
                e => BackendError::internal(format!("queueing the attachment: {e}")),
            })?;
        let txn_id = handle.transaction_id().to_string();
        self.timelines
            .keep_handle(timeline.room().room_id(), &handle);
        if let Some(content) = announced_content(&mut updates, handle.transaction_id()) {
            self.timelines.remember(&txn_id, content);
        }
        Ok(Sent {
            txn_id,
            already: false,
        })
    }

    /// `timeline.sendAttachment` with `direct`: the file is uploaded now,
    /// encrypted in an encrypted room (decided for each upload), and only
    /// the event goes through the send queue, under the transaction ID the
    /// caller chose. Once the file is uploaded, `claim` takes the upload away
    /// from `media.cancelUpload`: when a cancel came first it answers false
    /// and nothing is queued, so the answer is either "cancelled" or the
    /// queued event, never both.
    pub(super) async fn send_attachment_direct(
        &self,
        params: SendAttachmentParams,
        data: Vec<u8>,
        thumbnail: Option<Vec<u8>>,
        progress: SharedObservable<TransmissionProgress>,
        claim: impl FnOnce() -> bool,
    ) -> Result<Sent> {
        // Whether the room is encrypted is decided for each upload, asking
        // the homeserver (`Room::encryption_state_for_sending`): no wait for
        // sync is added. Fails at once when the session is ending.
        drop(self.queue_gate.queueing().await?);
        let timeline = self
            .timeline(&params.room_id, &params.focus, Some(params.show_hidden))
            .await?;
        let mime_type: mime::Mime = params
            .mime_type
            .parse()
            .unwrap_or(mime::APPLICATION_OCTET_STREAM);
        // Held through the upload: a call with the same ID waits, and then
        // finds the message queued, without uploading the file again.
        let chosen = match self
            .admit(
                timeline.room(),
                params.txn_id.as_deref(),
                "m.room.message",
                Some(attachment_msgtype(&mime_type)),
            )
            .await?
        {
            Admitted::Queue(chosen) => chosen,
            Admitted::Already(txn_id) => return Ok(already(txn_id)),
        };
        let mut content = params.content;
        let object = content
            .as_object_mut()
            .ok_or_else(|| BackendError::bad_request("the content must be an object"))?;
        Self::relate(&timeline, &params.focus, params.reply_to.as_deref(), object).await;
        let config = attachment_config(object, &params.filename, thumbnail.zip(params.thumbnail))?;
        let raw = timeline
            .room()
            .upload_attachment(&params.filename, &mime_type, data, config, progress)
            .await
            .context("uploading the attachment")?;
        // What the file went up as goes with the event until it is sent.
        let uploaded_clear = raw.get_field::<Value>("file").ok().flatten().is_none();
        // Uploaded unencrypted, but the room must be encrypted by now (this
        // device turned it on, or saw it on, meanwhile): the file is never
        // published so. Nothing is queued; the caller still has it, and
        // trying again uploads it encrypted.
        if raw.get_field::<Value>("file").ok().flatten().is_none()
            && (timeline.room().encryption_ever_seen()
                || self
                    .client
                    .requires_room_encryption(timeline.room().room_id()))
        {
            return Err(BackendError::new(
                ErrorCode::EncryptionPending,
                "the room turned encrypted while the file went up; it goes up again encrypted",
            ));
        }
        if !claim() {
            return Err(BackendError::new(
                ErrorCode::Cancelled,
                "the upload was canceled",
            ));
        }

        let _queueing = self.queue_gate.queueing().await?;
        let queue = timeline.room().send_queue();
        let (_, mut updates) = queue
            .subscribe()
            .await
            .map_err(|e| BackendError::internal(format!("opening the send queue: {e}")))?;
        let mut send = queue
            .send_raw(raw, "m.room.message".to_owned())
            .with_local_media(if uploaded_clear {
                matrix_sdk::store::LocalMediaStatus::Clear
            } else {
                matrix_sdk::store::LocalMediaStatus::Encrypted
            });
        if let Some((txn_id, _)) = &chosen {
            send = send.with_transaction_id(txn_id.clone());
        }
        let handle = send
            .await
            .map_err(|e| BackendError::internal(format!("queueing the attachment: {e}")))?;
        let txn_id = handle.transaction_id().to_string();
        self.timelines
            .keep_handle(timeline.room().room_id(), &handle);
        if let Some(content) = announced_content(&mut updates, handle.transaction_id()) {
            self.timelines.remember(&txn_id, content);
        }
        Ok(Sent {
            txn_id,
            already: false,
        })
    }

    /// Edits a message. One the homeserver has is edited past the room's
    /// send queue, so that the edit never holds back what is sent after it,
    /// and answered with what the homeserver said; it is not shown before
    /// the homeserver has it.
    ///
    /// Where the user has to say something about somebody's identity first
    /// (`replaced`), it waits in the queue, as a message does.
    ///
    /// One still on its way is edited in the send queue, which keeps the
    /// edit across restarts, and answered at once: the message shows the
    /// edit from then on. Not sent yet, it goes out as edited; being sent,
    /// the edit follows it as a replacement once it is.
    ///
    /// `cancel`, set by `timeline.cancelEdit`, stops it while it waits and
    /// has not been sent; once sending has started it is not taken back.
    pub(super) async fn edit(
        &self,
        params: EditParams,
        cancel: Option<watch::Receiver<bool>>,
    ) -> Result<Edited> {
        let cancel = EditCancel(cancel);
        let timeline = self
            .timeline(&params.room_id, &params.focus, Some(params.show_hidden))
            .await?;
        let item = self.find(&timeline, &params.item_id).await?;
        if item.content().is_redacted() {
            return Err(BackendError::bad_request("the message was deleted"));
        }
        let event_type = item
            .content()
            .event_type_str()
            .unwrap_or_else(|| "m.room.message".to_owned());
        let to_raw = |content: &Value| {
            serde_json::value::to_raw_value(content)
                .map(Raw::from_json)
                .context("the content")
        };

        // A message still in the send queue is changed there: the content it
        // goes out with when it has not left, otherwise an edit the queue
        // sends once it has. The new content keeps the message's relation,
        // a reply or a thread, which an edit's content leaves out.
        if let Some(handle) = item.local_echo_send_handle()
            && let Some(txn_id) = item.transaction_id()
        {
            let _queueing = self.queue_gate.queueing().await?;
            cancel.check()?;
            let mut content = params.content.clone();
            if let Some(relation) = self
                .timelines
                .sent_content(txn_id.as_str())
                .and_then(|sent| sent.get("m.relates_to").cloned())
                && let Some(object) = content.as_object_mut()
            {
                object.insert("m.relates_to".to_owned(), relation);
            }
            let queue_error = |e| BackendError::internal(format!("editing the queued event: {e}"));
            // Known before the queue changes: the update it sends may show
            // the message again before the call returns, and the message
            // must say what the edit says from then on.
            let before = self.timelines.sent_content(txn_id.as_str());
            let sent = EditTarget::Sent(txn_id.to_string());
            self.timelines.remember(txn_id.as_str(), content.clone());
            let replaced = async {
                handle
                    .edit_raw_in_place(to_raw(&content)?, event_type.clone())
                    .await
                    .map_err(queue_error)
            }
            .await;
            let followed = match replaced {
                Ok(false) => {
                    self.timelines
                        .queue_edit(sent.clone(), None, content.clone(), HashSet::new());
                    async {
                        handle
                            .edit_raw(to_raw(&content)?, event_type.clone())
                            .await
                            .map_err(queue_error)
                    }
                    .await
                }
                _ => Ok(false),
            };
            match (replaced, followed) {
                (Ok(true), _) | (_, Ok(true)) => return Ok(Edited { event_id: None }),
                (replaced, followed) => {
                    self.timelines.forget_queued_edit(&sent);
                    match before {
                        Some(before) => self.timelines.remember(txn_id.as_str(), before),
                        None => self.timelines.forget_sent(txn_id.as_str()),
                    }
                    replaced?;
                    followed?;
                }
            }
            #[cfg(feature = "test-hooks")]
            crate::test_hooks::edit_left_to_wait(timeline.room().room_id()).await;
        }

        // One on its way is edited once the homeserver has it.
        let target = match item.event_id() {
            Some(id) => id.to_owned(),
            None => {
                cancel
                    .unless(self.sent_event_id(&timeline, &params.item_id))
                    .await?
            }
        };
        // What the message shows now, for the emoji the edit adds. One that
        // was on its way shows it from the event the homeserver gave it.
        let sent_item = match item.latest_json() {
            Some(_) => None,
            None => timeline.item_by_event_id(&target).await,
        };
        if let Some(event) = sent_item
            .as_ref()
            .unwrap_or(&item)
            .latest_json()
            .and_then(raw_value)
            && let Some(content) = event.get("content")
        {
            let shown = content.get("m.new_content").unwrap_or(content);
            self.emoji.editing(target.as_str(), shown);
        }
        let replacement = replacement_of(&params.content, target.as_str(), params.mentions)?;

        // An earlier edit the send queue holds is not overtaken: this one
        // goes behind it, and shows at once as that one does. So does one
        // that waits for the user's word on somebody's identity: the message
        // says so there, with what the user can do.
        let current = self.find(&timeline, &params.item_id).await.ok();
        if current
            .as_ref()
            .is_some_and(|item| self.timelines.queued_edit(item, None).is_some())
            || !self.replaced_in(timeline.room()).await?.is_empty()
        {
            let _queueing = self.queue_gate.queueing().await?;
            cancel.check()?;
            return self
                .queue_edit_of_sent(
                    &timeline,
                    &target,
                    &event_type,
                    &replacement,
                    params.content,
                )
                .await;
        }

        // Like the queue, sent only after this run's first sync: the room may
        // have turned encryption on while this device was away.
        // The SDK's sleep: the web has no Tokio timer.
        cancel
            .unless(async {
                tokio::select! {
                    released = self.queue_gate.released() => released,
                    () = matrix_sdk::sleep::sleep(EDIT_WAIT) => Err(BackendError::internal(
                        "not connected to the homeserver yet",
                    )),
                }
            })
            .await?;
        // Deleted while the edit waited: not sent either, whether the
        // timeline shows the deletion on the item edited or on the event the
        // homeserver gave it.
        let deleted = self
            .find(&timeline, &params.item_id)
            .await
            .is_ok_and(|item| item.content().is_redacted())
            || timeline
                .item_by_event_id(&target)
                .await
                .is_some_and(|item| item.content().is_redacted());
        if deleted {
            return Err(BackendError::bad_request("the message was deleted"));
        }
        // The last moment the edit can be canceled: past it, it is on its
        // way.
        cancel.check()?;
        // Answered by a homeserver that is busy or failing: sent anew after a
        // pause, as the queue would, until it goes, is canceled or the pauses
        // run out. What kept it from being sent at all (the room's encryption,
        // a pause of the homeserver's, a token refreshed first) uses none of
        // them up, only time. Always as the same request, so that it is one
        // edit however often it arrives. A time the homeserver asked for is
        // waited out here, where the edit can be canceled; one longer than
        // the edit may take ends it at once.
        let txn_id = matrix_sdk::ruma::TransactionId::new();
        let mut pauses = EDIT_PAUSES.iter().copied();
        let mut unsent = EDIT_PAUSES[..3].iter().copied();
        let mut unsent_since = None;
        loop {
            let sent = timeline
                .room()
                .send_raw(&event_type, to_raw(&replacement)?)
                .with_transaction_id(&txn_id)
                .with_request_config(
                    matrix_sdk::config::RequestConfig::default()
                        .retry_limit(3)
                        .timeout(EDIT_WAIT),
                )
                // Tried again here, where it can be canceled in between.
                .held_briefly()
                .await;
            let error = match sent {
                Ok(sent) => {
                    return Ok(Edited {
                        event_id: Some(sent.response.event_id.to_string()),
                    });
                }
                Err(error) => error,
            };
            if super::send_queue::waits_for_identity(&error) {
                // Found while it was on its way.
                let _queueing = self.queue_gate.queueing().await?;
                cancel.check()?;
                return self
                    .queue_edit_of_sent(
                        &timeline,
                        &target,
                        &event_type,
                        &replacement,
                        params.content,
                    )
                    .await;
            }
            let not_sent = match &error {
                matrix_sdk::Error::EncryptionHeld(hold) => hold.is_recoverable(),
                matrix_sdk::Error::RoomKeyRecipientsUnsettled => true,
                matrix_sdk::Error::Http(http) => {
                    matches!(**http, matrix_sdk::HttpError::RefreshedNotReplayed)
                }
                _ => false,
            };
            let may_pass = matches!(&error, matrix_sdk::Error::Http(http)
                if http.as_client_api_error().is_some() && http.may_pass());
            let since = *unsent_since.get_or_insert_with(matrix_sdk::ruma::time::Instant::now);
            let asked = timeline
                .room()
                .asked_to_wait(&error)
                .filter(|_| not_sent || may_pass);
            let pause = if not_sent || asked.is_some() {
                (since.elapsed() < EDIT_UNSENT).then(|| unsent.next().unwrap_or(EDIT_PAUSES[2]))
            } else {
                pauses.next().filter(|_| may_pass)
            };
            let pause = pause
                .map(|pause| {
                    super::send_queue::past_refusal(self, pause.max(asked.unwrap_or_default()))
                })
                .filter(|pause| since.elapsed() + *pause <= EDIT_UNSENT);
            match pause {
                Some(pause) => {
                    cancel
                        .unless(async {
                            matrix_sdk::sleep::sleep(pause).await;
                            Ok(())
                        })
                        .await?;
                    cancel.check()?;
                }
                None => return Err(error).context("sending the edit"),
            }
        }
    }

    /// Puts an edit of a message the homeserver has into the send queue,
    /// which the caller holds open: `replacement` is what is sent, `content`
    /// what the message shows from then on.
    async fn queue_edit_of_sent(
        &self,
        timeline: &SdkTimeline,
        target: &matrix_sdk::ruma::EventId,
        event_type: &str,
        replacement: &Value,
        content: Value,
    ) -> Result<Edited> {
        let raw = serde_json::value::to_raw_value(replacement)
            .map(Raw::from_json)
            .context("the content")?;
        // Known before the queue has it: the update it sends may show the
        // message again before the call returns.
        let edited = EditTarget::Event(target.to_string());
        let earlier = self.timelines.queued_edit_of(&edited);
        let known = edits_known_here(timeline.room(), target.as_str()).await;
        self.timelines
            .queue_edit(edited.clone(), None, content.clone(), known.clone());
        let queued = timeline
            .room()
            .send_queue()
            .send_raw(raw, event_type.to_owned())
            .await;
        match queued {
            Ok(handle) => {
                let transaction_id = handle.transaction_id().to_string();
                self.timelines
                    .queue_edit(edited, Some(transaction_id), content, known);
                Ok(Edited { event_id: None })
            }
            Err(error) => {
                self.timelines.forget_queued_edit(&edited);
                if let Some(earlier) = earlier {
                    self.timelines.restore_queued_edit(earlier);
                }
                Err(BackendError::internal(format!(
                    "queueing the edit: {error}"
                )))
            }
        }
    }

    /// The event ID of a message of the account's that is being sent, once
    /// the homeserver has it.
    async fn sent_event_id(&self, timeline: &SdkTimeline, item_id: &str) -> Result<OwnedEventId> {
        // Counted in steps rather than read from a clock: the web has no
        // Tokio timer.
        const STEP: std::time::Duration = std::time::Duration::from_millis(200);
        let mut waited = std::time::Duration::ZERO;
        loop {
            let item = self.find(timeline, item_id).await?;
            if let Some(id) = item.event_id() {
                return Ok(id.to_owned());
            }
            if matches!(
                item.send_state(),
                Some(EventSendState::SendingFailed {
                    is_recoverable: false,
                    ..
                })
            ) {
                return Err(BackendError::bad_request(
                    "the message being edited was not sent",
                ));
            }
            if waited >= EDIT_WAIT {
                return Err(BackendError::internal(
                    "still waiting for the message being edited to be sent",
                ));
            }
            matrix_sdk::sleep::sleep(STEP).await;
            waited += STEP;
        }
    }

    pub(super) async fn redact(&self, params: RedactParams) -> Result<()> {
        let _queueing = self.queue_gate.queueing().await?;
        let timeline = self
            .timeline(&params.room_id, &params.focus, Some(params.show_hidden))
            .await?;
        let item = self.find(&timeline, &params.item_id).await?;
        // A message of the account's own with emoji no longer counts, also
        // where another device learned it.
        if item.is_own()
            && let Some(event_id) = item.event_id()
            && item
                .latest_json()
                .and_then(raw_value)
                .and_then(|event| event.get("content").map(super::emoji::shows_emoji))
                .unwrap_or(false)
        {
            self.emoji.redacting(event_id.as_str());
        }
        timeline
            .redact(&item.identifier(), params.reason.as_deref())
            .await
            .context("removing the event")
    }

    pub(super) async fn react(&self, params: ReactParams) -> Result<()> {
        let _queueing = self.queue_gate.queueing().await?;
        let timeline = self
            .timeline(&params.room_id, &params.focus, Some(params.show_hidden))
            .await?;
        let item = self.find(&timeline, &params.item_id).await?;
        // MSC4027's name for a custom emoji, and its unstable one, which
        // clients that know only the proposal read.
        let extra = params.shortcode.map(|shortcode| {
            let mut extra = serde_json::Map::new();
            extra.insert(
                "com.beeper.reaction.shortcode".to_owned(),
                Value::String(shortcode.clone()),
            );
            extra.insert("shortcode".to_owned(), Value::String(shortcode));
            extra
        });
        let target = item.event_id().map(ToString::to_string);
        if let Some(target) = &target {
            self.emoji
                .reacting(target, &params.key, params.join == Some(true));
        }
        let added = timeline
            .toggle_reaction_with_extra_content(&item.identifier(), &params.key, extra)
            .await
            .context("reacting")?;
        if !added && let Some(target) = &target {
            self.emoji.reaction_withdrawn(target, &params.key);
        }
        Ok(())
    }

    pub(super) async fn retry(&self, params: ItemParams) -> Result<()> {
        let timeline = self
            .timeline(&params.room_id, &params.focus, Some(params.show_hidden))
            .await?;
        let item = self.find(&timeline, &params.item_id).await?;
        // What was taken over with it goes with it (`unsent`).
        let room_id = timeline.room().room_id();
        let along = item
            .transaction_id()
            .map(ToOwned::to_owned)
            .or_else(|| Some(self.timelines.queued_request(item.event_id())?.into()))
            .map(|message| self.queue_gate.waits.behind(room_id, &message))
            .unwrap_or_default();
        timeline
            .retry_send(&item.identifier(), unsent_of(&item))
            .await
            .context("retrying")?;
        let gone_along = super::send_queue::retry_taken_over(timeline.room(), &along).await;
        // A recoverable failure stopped the room's queue rather than the
        // request; retrying starts the queue at once.
        super::send_queue::resume(&self.queue_gate, timeline.room());
        gone_along
    }

    /// Takes back what has not gone out. A message whose request is on its
    /// way goes out, and the answer says so: the timeline then shows it as
    /// sent, with the usual means to delete it.
    pub(super) async fn cancel(&self, params: ItemParams) -> Result<Cancelled> {
        let timeline = self
            .timeline(&params.room_id, &params.focus, Some(params.show_hidden))
            .await?;
        let item = match self.find(&timeline, &params.item_id).await {
            Ok(item) => item,
            // A message queued a moment ago, by the transaction ID it was
            // queued under: its local echo may not be in the timeline yet.
            Err(error) => match self.timelines.handle(&params.room_id, &params.item_id) {
                Some(handle) => {
                    let cancelled = handle
                        .abort_unless_being_sent()
                        .await
                        .map_err(|e| BackendError::internal(format!("canceling: {e}")))?;
                    return Ok(Cancelled { cancelled });
                }
                // Any message still in the room's queue, by its transaction
                // ID, also one an earlier run queued.
                None => {
                    let queued = timeline
                        .room()
                        .send_queue()
                        .subscribe()
                        .await
                        .map_err(|e| BackendError::internal(format!("reading the queue: {e}")))?
                        .0
                        .into_iter()
                        .find(|echo| echo.transaction_id.as_str() == params.item_id);
                    let Some(queued) = queued else {
                        return Err(error);
                    };
                    let cancelled = match queued.content {
                        matrix_sdk::send_queue::LocalEchoContent::Event { send_handle, .. } => {
                            send_handle
                                .abort_unless_being_sent()
                                .await
                                .map_err(|e| BackendError::internal(format!("canceling: {e}")))?
                        }
                        _ => false,
                    };
                    return Ok(Cancelled { cancelled });
                }
            },
        };
        let cancelled = timeline
            .abort_send(&item.identifier(), unsent_of(&item))
            .await
            .context("canceling")?;
        Ok(Cancelled { cancelled })
    }

    /// The room's turn to write its read marker. Reads of a room go one at
    /// a time, in the order asked (the page's own read and Escape or Mark as
    /// Read can be asked in the same moment), and the turn holds the marker
    /// written last in this run: one written later never goes before it
    /// (see [`Active::read_goes_back`]), since the homeserver keeps whichever
    /// marker it was given last.
    pub(super) async fn read_turn(&self, room_id: &RoomId) -> ReadTurn {
        let slot = self
            .timelines
            .reads
            .lock()
            .unwrap()
            .entry(room_id.to_owned())
            .or_default()
            .clone();
        slot.lock_owned().await
    }

    /// Whether this very read was written an instant ago. The page asks for
    /// it again for as long as no sync has brought it back, which can take a
    /// moment. Not for longer: another device can have moved the marker.
    fn just_written(&self, room_id: &RoomId, target: &EventId) -> bool {
        let written = self.timelines.seen_written.lock().unwrap();
        written
            .get(room_id)
            .is_some_and(|(last, at)| last == target && at.elapsed() < READ_COMES_BACK)
    }

    /// Whether writing `target` would move the marker this run wrote back.
    pub(super) async fn read_goes_back(
        &self,
        room: &matrix_sdk::Room,
        turn: &ReadTurn,
        target: &EventId,
    ) -> bool {
        let Some(last) = turn.as_ref() else {
            return false;
        };
        self.read_precedes(room, target, last).await
    }

    /// Whether `target` comes before `last` in the room: false where the
    /// order is not known (`read_order`).
    pub(super) async fn read_precedes(
        &self,
        room: &matrix_sdk::Room,
        target: &EventId,
        last: &EventId,
    ) -> bool {
        self.read_order(room, target, last).await.unwrap_or(false)
    }

    /// `read_order` as far as what is held here tells: the live timeline, or
    /// the room's cache.
    pub(super) async fn read_order_held(
        &self,
        room: &matrix_sdk::Room,
        target: &EventId,
        last: &EventId,
    ) -> Option<bool> {
        if last == target {
            return Some(false);
        }
        if let Some(timeline) = self
            .timelines
            .built(room.room_id().as_str(), &Focus::Live)
            .await
        {
            let shown = shown_event_ids(&timeline).await;
            let latest = timeline.latest_event_id().await;
            let place = |id: &EventId| {
                shown
                    .iter()
                    .position(|shown| shown == id)
                    .or_else(|| (latest.as_deref() == Some(id)).then_some(shown.len()))
            };
            if let (Some(target), Some(last)) = (place(target), place(last)) {
                return Some(target < last);
            }
        }
        if let Some((cache, _handles)) = crate::util::room_event_cache(room).await {
            let mut newest_is_last = None;
            let ordered = cache
                .rfind_map_event_in_memory_by(|event| {
                    let id = event.event_id()?;
                    if id == last {
                        newest_is_last.replace(true)
                    } else if id == target {
                        newest_is_last.replace(false)
                    } else {
                        None
                    }
                })
                .await;
            return ordered.ok().flatten();
        }
        None
    }

    /// Whether `target` comes before `last` in the room, by the live
    /// timeline, the room's cache, or the homeserver's events after
    /// `target`, including receipts on hidden thread replies. An error where
    /// none of them could tell.
    pub(super) async fn read_order(
        &self,
        room: &matrix_sdk::Room,
        target: &EventId,
        last: &EventId,
    ) -> std::result::Result<bool, Unplaced> {
        if let Some(precedes) = self.read_order_held(room, target, last).await {
            return Ok(precedes);
        }
        // The homeserver's own order: `last` is after `target` exactly when
        // it is among the events after `target`, read forward from it to
        // the room's end (`target` is what the user has on screen, near that
        // end). Times are not used: they can tie, or disagree between
        // homeservers. Too far to read, or the homeserver not answering: not
        // known.
        // One such look at the room's history at a time; none right after one
        // the homeserver did not answer.
        let walk = Walk::try_of_order(&self.user_id, room.room_id())
            .await
            .ok_or(Unplaced::NotNow)?;
        let names_last = |event: &matrix_sdk::deserialized_responses::TimelineEvent| {
            event.event_id() == Some(last)
        };
        let context = room
            // The members of the events alone, not the room's whole state.
            .event_with_context(
                target,
                true,
                READ_ORDER_CONTEXT.into(),
                Some(page_config(&self.client)),
            )
            .await?;
        if context.events_after.iter().any(names_last) {
            walk.finish();
            return Ok(true);
        }
        if context.events_before.iter().any(names_last) {
            walk.finish();
            return Ok(false);
        }
        // How many events after `target` the context holds is the
        // homeserver's choice (Synapse gives half of them before): the rest
        // is read until a page comes back empty.
        let mut from = context.next_batch_token;
        let mut end_reached = false;
        for _ in 0..READ_ORDER_PAGES {
            if end_reached {
                break;
            }
            let Some(token) = from.take() else {
                end_reached = true;
                break;
            };
            let mut options = matrix_sdk::room::MessagesOptions::forward().from(token.as_str());
            options.limit = READ_ORDER_PAGE.into();
            options.request_config = Some(page_config(&self.client));
            let page = room.messages(options).await?;
            if page.chunk.iter().any(names_last) {
                walk.finish();
                return Ok(true);
            }
            // An empty page is the end only where nothing follows it, and a
            // page that leads back to itself leads nowhere.
            let again = page.end.as_ref() == Some(&token);
            end_reached = page.end.is_none() || again && page.chunk.is_empty();
            if again {
                break;
            }
            from = page.end;
        }
        walk.finish();
        // Not after `target`: before it, or not in the room at all.
        end_reached.then_some(false).ok_or(Unplaced::Unknown)
    }

    /// `read_order`, asked again for as long as the homeserver cannot be
    /// asked. None where the order cannot be found out.
    pub(super) async fn read_order_in_time(
        &self,
        room: &matrix_sdk::Room,
        target: &EventId,
        last: &EventId,
    ) -> Option<bool> {
        let mut attempt = 0;
        loop {
            match self.read_order(room, target, last).await {
                Ok(precedes) => return Some(precedes),
                Err(Unplaced::Unknown) => return None,
                Err(Unplaced::NotNow) => {
                    matrix_sdk::sleep::sleep(next_try(attempt)).await;
                    attempt += 1;
                }
            }
        }
    }

    /// The account's read marker and receipts in the room as they are, each
    /// placed once against `target` (`ahead`: whether it is at or after it).
    /// While the homeserver cannot be asked, this waits and asks again: the
    /// read shows already, and giving it up would show the room unread until
    /// the next try. One that cannot be placed at all is not written over.
    async fn place_stored_reads(
        &self,
        room: &matrix_sdk::Room,
        target: &EventId,
        ahead: &mut HashMap<OwnedEventId, bool>,
    ) -> Result<(Option<OwnedEventId>, Vec<OwnedEventId>)> {
        use matrix_sdk::ruma::events::receipt::{ReceiptThread, ReceiptType as Kind};
        let stored_marker = super::ledger::fully_read(room).await;
        let mut stored_receipts = Vec::new();
        for thread in [ReceiptThread::Unthreaded, ReceiptThread::Main] {
            for kind in [Kind::Read, Kind::ReadPrivate] {
                if let Ok(Some((event_id, _))) = room
                    .load_user_receipt(kind, &thread, room.own_user_id())
                    .await
                {
                    stored_receipts.push(event_id);
                }
            }
        }
        for stored in stored_marker.iter().chain(&stored_receipts) {
            if ahead.contains_key(stored) {
                continue;
            }
            let at_or_after = stored == target
                || self
                    .read_order_in_time(room, target, stored)
                    .await
                    .ok_or_else(|| {
                        BackendError::new(
                            ErrorCode::Network,
                            "the account's read position could not be placed",
                        )
                    })?;
            ahead.insert(stored.clone(), at_or_after);
        }
        Ok((stored_marker, stored_receipts))
    }

    /// Writes the read of what the user has seen, up to `target`: the
    /// fully-read marker, and a receipt that reads nothing in a thread the
    /// user has not opened. Where a receipt for the room as a whole on
    /// `target` would read no unread reply of a thread
    /// (`ledger::room_receipt_reads_nothing_new`), both go in one request,
    /// as v1.9.3 wrote them; otherwise the receipt is for the room's own
    /// timeline. Neither goes on its own event in place of `target` when
    /// `target` is the user's own message (the SDK's timeline would move the
    /// receipt back to someone else's message, or leave it out), and neither
    /// goes back: a marker or a receipt of the account's at or after
    /// `target` (written by another device) is left as it is.
    pub(super) async fn write_seen_read(
        &self,
        room: &matrix_sdk::Room,
        target: &EventId,
        ahead: &mut HashMap<OwnedEventId, bool>,
        private: bool,
        writes: &ReadWrites,
    ) -> Result<()> {
        use matrix_sdk::ruma::events::receipt::ReceiptThread;
        let (stored_marker, stored_receipts) = self.place_stored_reads(room, target, ahead).await?;
        let marker = !stored_marker.as_ref().is_some_and(|stored| ahead[stored]);
        let receipt = !stored_receipts.iter().any(|stored| ahead[stored]);
        let whole_room =
            receipt && super::ledger::room_receipt_reads_nothing_new(room, target).await;
        // No unread reply is left before it: the whole room is read here.
        let here = match whole_room {
            true => Some(self.book.read_here(room, Scope::All, target, None).await),
            false => None,
        };
        let mut receipts = Receipts::new();
        if marker {
            receipts = receipts.fully_read_marker(target.to_owned());
        }
        if whole_room {
            receipts = if private {
                receipts.private_read_receipt(target.to_owned())
            } else {
                receipts.public_read_receipt(target.to_owned())
            };
        }
        let written = writes
            .write("marking as read", || {
                room.send_multiple_receipts(receipts.clone())
            })
            .await;
        if let Some(here) = here
            && stands(&written)
        {
            here.taken();
        }
        written?;
        if receipt && !whole_room {
            let kind = if private {
                matrix_sdk::ruma::api::client::receipt::create_receipt::v3::ReceiptType::ReadPrivate
            } else {
                matrix_sdk::ruma::api::client::receipt::create_receipt::v3::ReceiptType::Read
            };
            writes
                .write("marking as read", || {
                    room.send_single_receipt(kind.clone(), ReceiptThread::Main, target.to_owned())
                })
                .await?;
        }
        Ok(())
    }

    pub(super) async fn mark_read(&self, params: MarkReadParams) -> Result<()> {
        let mut kept = Vec::new();
        let written = self.write_read(params, &mut kept).await;
        kept.into_iter().for_each(KeptAct::done);
        written
    }

    /// `kept`: what is kept for the next start should this not come to its
    /// end.
    async fn write_read(&self, params: MarkReadParams, kept: &mut Vec<KeptAct>) -> Result<()> {
        // Before anything is waited for: a mark set meanwhile is newer.
        let seen_at = crate::util::now_ms().saturating_sub(params.seen_ago.unwrap_or_default());
        let timeline = self
            .timeline(&params.room_id, &params.focus, Some(params.show_hidden))
            .await?;
        let receipt_type = if params.private {
            ReceiptType::ReadPrivate
        } else {
            ReceiptType::Read
        };
        let writes = ReadWrites::for_one_room().keeping(&self.kept);
        // The event the user has seen, for a read the page makes on its own:
        // nothing after it that the timeline shows is read with it.
        let seen = params.up_to.as_deref().map(event_id).transpose()?;
        // The mark goes with the read, as the count does, but not one set
        // after the event was seen; reading a thread leaves it, and Mark as
        // Read clears it itself.
        let marked_since = || seen.is_some() && self.book.marked_since(timeline.room(), seen_at);
        let (mark, clear) = match &params.focus {
            Focus::Thread { .. } => (None, None),
            Focus::Live if seen.is_none() => (None, None),
            _ if marked_since() => (None, None),
            _ => (
                self.book.mark_here(timeline.room(), false),
                self.book.mark_to_clear(timeline.room()),
            ),
        };
        // What the homeserver refused of a read the page made on its own.
        let mut refused = None;
        match &params.focus {
            Focus::Live => {
                let Some(seen) = &seen else {
                    // The explicit action reads the whole room, including
                    // threads, and preserves a newer room-wide receipt.
                    return self
                        .mark_room_read(MarkRoomReadParams {
                            room_id: params.room_id,
                            private: params.private,
                            main_only: false,
                            keep_marked_unread: false,
                        })
                        .await;
                };
                let latest = timeline.latest_event_id().await;
                let shown = shown_event_ids(&timeline).await;
                let target = read_target(&shown, latest, seen).ok_or_else(|| {
                    BackendError::not_found("the seen event is not in the timeline")
                })?;
                // Read here from now on: the rest waits for the homeserver.
                let here = self
                    .book
                    .read_here(timeline.room(), Scope::Main, &target, None)
                    .await;
                let act =
                    self.keep_read(timeline.room(), Scope::Main, &target, params.private, &here);
                kept.extend(act.await);
                if clear.is_some() {
                    kept.extend(self.kept.clear(timeline.room().room_id()));
                }
                // Placed before it is this read's turn: the homeserver may be
                // asked, and Mark as Read does not wait for that.
                let mut ahead = HashMap::new();
                self.place_stored_reads(timeline.room(), &target, &mut ahead)
                    .await?;
                let mut turn = self.read_turn(timeline.room().room_id()).await;
                // Nothing to write where a read that covered more was written
                // meanwhile.
                if !self.just_written(timeline.room().room_id(), &target)
                    && !self.read_goes_back(timeline.room(), &turn, &target).await
                {
                    self.reading_here(timeline.room().room_id(), &target).await;
                    match self
                        .write_seen_read(
                            timeline.room(),
                            &target,
                            &mut ahead,
                            params.private,
                            &writes,
                        )
                        .await
                    {
                        Ok(()) => {
                            self.timelines.seen_written.lock().unwrap().insert(
                                timeline.room().room_id().to_owned(),
                                (target.clone(), Instant::now()),
                            );
                            *turn = Some(target);
                        }
                        Err(error) if refused_for_good(&error) => refused = Some(error),
                        Err(error) => return Err(error),
                    }
                }
                here.taken();
            }
            Focus::Thread { root_id } => {
                // A thread is read up to its newest reply that still says it
                // is one: the homeserver refuses a thread's receipt on the
                // message the thread starts at, which is in the room's own
                // timeline, and on a removed reply, which no longer says
                // where it belongs. A read the page makes on its own stops
                // at the reply the user has seen.
                let items = timeline.items().await;
                let events: Vec<_> = items.iter().filter_map(|item| item.as_event()).collect();
                let end = match &seen {
                    Some(seen) => {
                        events
                            .iter()
                            .position(|event| event.event_id() == Some(seen.as_ref()))
                            .ok_or_else(|| {
                                BackendError::not_found("the seen event is not in the thread")
                            })?
                            + 1
                    }
                    None => events.len(),
                };
                let newest = events[..end]
                    .iter()
                    .rev()
                    .filter(|event| !event.content().is_redacted())
                    .filter_map(|event| event.event_id().map(ToOwned::to_owned))
                    .find(|event_id| event_id.as_str() != root_id);
                if let Some(event_id) = newest {
                    let ids = |events: &[&matrix_sdk_ui::timeline::EventTimelineItem]| {
                        events
                            .iter()
                            .filter_map(|event| event.event_id().map(ToOwned::to_owned))
                            .collect::<HashSet<OwnedEventId>>()
                    };
                    let view = ThreadView {
                        read: ids(&events[..end]),
                        ts: events[..end]
                            .iter()
                            .map(|event| u64::from(event.timestamp().get()))
                            .max()
                            .unwrap_or_default(),
                        after: ids(&events[end..]),
                    };
                    let here = match EventId::parse(root_id).map(Scope::Thread) {
                        Ok(thread) => {
                            let room = timeline.room();
                            let here = self
                                .book
                                .read_here(room, thread.clone(), &event_id, Some(&view))
                                .await;
                            let act =
                                self.keep_read(room, thread, &event_id, params.private, &here);
                            kept.extend(act.await);
                            Some(here)
                        }
                        Err(_) => None,
                    };
                    self.reading_here(timeline.room().room_id(), &event_id)
                        .await;
                    let written = writes
                        .write("marking as read", || {
                            timeline.send_single_receipt(receipt_type.clone(), event_id.clone())
                        })
                        .await;
                    if let Some(here) = here
                        && (written.is_ok() || (seen.is_some() && stands(&written)))
                    {
                        here.taken();
                    }
                    written?;
                }
                // Reading a thread leaves the room's unread mark alone: the
                // mark is about the room.
                return Ok(());
            }
            Focus::Event { .. } | Focus::Pinned => match &seen {
                Some(seen) => {
                    let shown = shown_event_ids(&timeline).await;
                    if !shown.contains(seen) {
                        return Err(BackendError::not_found(
                            "the seen event is not in the timeline",
                        ));
                    }
                    self.reading_here(timeline.room().room_id(), seen).await;
                    writes
                        .write("marking as read", || {
                            timeline.send_single_receipt(receipt_type.clone(), seen.clone())
                        })
                        .await?;
                }
                None => {
                    if let Some(latest) = timeline.latest_event_id().await {
                        self.reading_here(timeline.room().room_id(), &latest).await;
                    }
                    writes
                        .write("marking as read", || {
                            timeline.mark_as_read(receipt_type.clone())
                        })
                        .await?;
                }
            },
        }
        if let Some(clear) = clear {
            let stands = || clear.stands() && !marked_since();
            clear_unread_mark(timeline.room(), &writes, stands).await?;
            if let Some(mark) = mark
                && (!marked_since() || !clear.stands())
            {
                mark.taken();
            }
            // One that another device set meanwhile shows again.
        }
        refused.map_or(Ok(()), Err)
    }

    pub(super) async fn event_raw(&self, params: EventParams) -> Result<Json> {
        let room = self.room(&params.room_id)?;
        let event = room
            .load_or_fetch_event(&event_id(&params.event_id)?, None)
            .await
            .context("loading the event")?;
        let raw = raw_value(event.raw())
            .ok_or_else(|| BackendError::internal("the event is not valid JSON"))?;
        // A copy fetched now may be the first to say it was redacted.
        self.search_saw(room.room_id().as_str(), &raw).await;
        // One held here may not know yet what the search index does.
        let raw = self.as_known_here(&room, raw).await;
        // Someone else's vote is shown only in what its poll shows: on its
        // own, as a pin, it would tell who chose what in a poll that keeps
        // that to itself.
        if others_vote(&raw, &self.user_id) {
            return Err(BackendError::not_found("no such event"));
        }
        // Nothing of a user the account ignores (a pin's preview, a reply
        // restored to the composer): as `event.item`.
        if let Some(sender) = event.sender()
            && self.client.is_user_ignored(&sender).await
        {
            return Err(BackendError::not_found("no such event"));
        }
        Ok(raw)
    }

    /// Local metadata for comparing the timeline's decryption failure with
    /// the key and event that are currently in the stores.
    pub(super) async fn event_decryption_info(&self, params: EventParams) -> Result<Json> {
        use matrix_sdk::{
            deserialized_responses::{TimelineEventKind, UnableToDecryptReason},
            encryption::backups::BackupState,
        };
        use matrix_sdk_base::{
            crypto::vodozemac::{Ed25519PublicKey, megolm::MegolmMessage},
            event_cache::store::EventCacheStoreLockState,
        };

        #[derive(serde::Deserialize)]
        struct EncryptedContent {
            ciphertext: String,
        }

        let room = self.room(&params.room_id)?;
        let id = event_id(&params.event_id)?;
        let encryption = self.client.encryption();
        let event = {
            let store = match self.client.event_cache_store().lock().await {
                Ok(
                    EventCacheStoreLockState::Clean(store) | EventCacheStoreLockState::Dirty(store),
                ) => store,
                Err(error) => {
                    return Err(BackendError::internal(format!(
                        "reading the event cache: {error}"
                    )));
                }
            };
            store
                .find_event(room.room_id(), &id)
                .await
                .map_err(|error| {
                    BackendError::internal(format!("reading the cached event: {error}"))
                })?
        };
        let session_id = event
            .as_ref()
            .and_then(|event| event.kind.session_id())
            .filter(|id| Ed25519PublicKey::from_base64(id).is_ok());
        let index = match session_id {
            Some(session_id) => encryption
                .room_key_first_known_index(room.room_id(), session_id)
                .await
                .map_err(matrix_sdk::Error::from)
                .context("reading room key coverage")?,
            None => None,
        };
        let (message_index, reason) = match event.as_ref().map(|event| &event.kind) {
            Some(TimelineEventKind::UnableToDecrypt { event, utd_info }) => {
                let message_index = event
                    .get_field::<EncryptedContent>("content")
                    .ok()
                    .flatten()
                    .and_then(|content| MegolmMessage::from_base64(&content.ciphertext).ok())
                    .map(|message| message.message_index());
                let reason = match &utd_info.reason {
                    UnableToDecryptReason::Unknown => "unknown",
                    UnableToDecryptReason::MalformedEncryptedEvent => "malformedEncryptedEvent",
                    UnableToDecryptReason::MissingMegolmSession {
                        withheld_code: None,
                    } => "missingMegolmSession",
                    UnableToDecryptReason::MissingMegolmSession {
                        withheld_code: Some(_),
                    } => "withheldMegolmSession",
                    UnableToDecryptReason::UnknownMegolmMessageIndex => "unknownMegolmMessageIndex",
                    UnableToDecryptReason::MegolmDecryptionFailure => "megolmDecryptionFailure",
                    UnableToDecryptReason::PayloadDeserializationFailure => {
                        "payloadDeserializationFailure"
                    }
                    UnableToDecryptReason::MismatchedIdentityKeys => "mismatchedIdentityKeys",
                    UnableToDecryptReason::SenderIdentityNotTrusted(_) => {
                        "senderIdentityNotTrusted"
                    }
                    #[allow(unreachable_patterns)]
                    _ => "unknown",
                };
                (message_index, Some(reason))
            }
            _ => (None, None),
        };
        let device = encryption
            .get_own_device()
            .await
            .map_err(matrix_sdk::Error::from)
            .context("reading current device verification")?;
        let backups = encryption.backups();
        let backup = backups.state();
        let lookup = session_id.and_then(|id| backups.room_key_lookup_state(room.room_id(), id));
        Ok(serde_json::json!({
            "eventId": id,
            "sessionId": session_id,
            "messageIndex": message_index,
            "sessionInStore": session_id.map(|_| index.is_some()),
            "firstKnownIndex": index,
            "deviceVerified": device.map(|device| device.is_verified_with_cross_signing()),
            "backupUsable": backup == BackupState::Enabled,
            "backupState": lower_first(&format!("{backup:?}")),
            "backupLookup": lookup.map(|state| lower_first(&format!("{state:?}"))),
            "recoveryState": lower_first(&format!("{:?}", encryption.recovery().state())),
            "decryptionError": reason,
            "cacheState": event.as_ref().map(|event| match event.kind {
                TimelineEventKind::UnableToDecrypt { .. } => "unableToDecrypt",
                TimelineEventKind::Decrypted(_) => "decrypted",
                TimelineEventKind::PlainText { .. } => "plainText",
            }),
        }))
    }

    /// One event of a room, and what it reads after its latest edit when it
    /// has one: an edit this device has, else the one the homeserver bundles
    /// with it. A deleted edit is not one. `fresh` reads the event from the
    /// homeserver, never this device's copies. The last value says whether
    /// every edit was checked against what the search index knows redacted.
    pub(super) async fn with_latest_edit(
        &self,
        room: &matrix_sdk::Room,
        id: &EventId,
        fresh: bool,
    ) -> Result<(TimelineEvent, Value, Option<Value>, bool)> {
        self.with_latest_edit_by(room, id, fresh, None).await
    }

    /// As [`Self::with_latest_edit`], asking the search index again while
    /// it answers busy, until `deadline`: what was read from the homeserver
    /// is not read again for it.
    pub(super) async fn with_latest_edit_by(
        &self,
        room: &matrix_sdk::Room,
        id: &EventId,
        fresh: bool,
        deadline: Option<matrix_sdk::ruma::time::Instant>,
    ) -> Result<(TimelineEvent, Value, Option<Value>, bool)> {
        let (event, raw, shown, checked, _) = self.with_edits(room, id, fresh, deadline).await?;
        Ok((event, raw, shown, checked))
    }

    /// As [`Self::with_latest_edit_by`], and the edits known here.
    async fn with_edits(
        &self,
        room: &matrix_sdk::Room,
        id: &EventId,
        fresh: bool,
        deadline: Option<matrix_sdk::ruma::time::Instant>,
    ) -> Result<(TimelineEvent, Value, Option<Value>, bool, Vec<KnownEdit>)> {
        let cache = if fresh {
            None
        } else {
            crate::util::room_event_cache(room).await
        };
        let cached = match &cache {
            Some((cache, _handles)) => cache
                .find_event_with_relations(id, Some(vec![RelationType::Replacement]))
                .await
                .ok()
                .flatten(),
            None => None,
        };
        // Not in the cache (or not read from it): from the homeserver, from
        // the event's context when it refuses the event alone, as for a
        // reply line (see `replies::load`).
        let (event, edits) = match cached {
            Some(found) => found,
            None => super::replies::load(room, id, true, None)
                .await
                .context("loading the event")?,
        };
        let raw = raw_value(event.raw())
            .ok_or_else(|| BackendError::internal("the event is not valid JSON"))?;
        // Every copy of its edits known here: the cached ones, and the one
        // the homeserver bundled, with the cache's copy of that one, which
        // says whether it was redacted since.
        let encrypted = super::mentions::came_encrypted(&event);
        let copy = |edit: &TimelineEvent| super::mentions::edit_copy(encrypted, edit);
        let mut copies: Vec<Value> = edits.iter().filter_map(copy).collect();
        let bundled = if super::mentions::redacted(&raw) {
            None
        } else {
            self.bundled_edit(room, &event).await
        };
        let read = bundled
            .as_ref()
            .is_some_and(|edit| super::mentions::replacement_of(edit).is_some());
        if let Some(bundled) = bundled {
            if let Some((cache, _handles)) = &cache
                && let Some(edit_id) = bundled["event_id"]
                    .as_str()
                    .and_then(|id| EventId::parse(id).ok())
                && let Ok(Some(copy)) = cache.find_event(&edit_id).await
            {
                copies.extend(super::mentions::edit_copy(encrypted, &copy));
            }
            copies.push(bundled);
        }
        if fresh
            && !read
            && !super::mentions::redacted(&raw)
            && (raw.pointer("/unsigned/m.relations/m.replace").is_some()
                || !super::replies::bundles_edits(room).await)
        {
            // A homeserver that bundles no edit with the event (Tuwunel) is
            // asked for its newest edits, as any is when the one it bundled
            // cannot be read or is none.
            let edits = super::replies::newest_edits(room, id, encrypted).await;
            copies.extend(edits.unwrap_or_default());
        }
        // A copy fetched now may be the first to say it, or an edit of it,
        // was redacted.
        self.search_saw_all(
            room.room_id().as_str(),
            std::iter::once(&raw).chain(&copies),
        )
        .await;
        // An edit the search index knows redacted, which the SDK's copy may
        // not know yet, is not one.
        let edit_ids: Vec<String> = copies
            .iter()
            .filter_map(|copy| copy["event_id"].as_str().map(str::to_owned))
            .collect();
        let checked = match self
            .search_known_redacted_by(room.room_id().as_str(), edit_ids, deadline)
            .await
        {
            Some(redacted) => {
                copies.retain(|copy| {
                    copy["event_id"]
                        .as_str()
                        .is_none_or(|id| !redacted.contains(id))
                });
                true
            }
            None => false,
        };
        let shown = super::mentions::latest_content(&raw, &copies);
        let known = copies
            .iter()
            .filter(|copy| copy["sender"] == raw["sender"])
            .filter_map(|copy| {
                Some((
                    copy["event_id"].as_str()?.to_owned(),
                    copy["origin_server_ts"].as_u64(),
                    copy.pointer("/content/m.new_content").cloned(),
                ))
            })
            .collect();
        Ok((event, raw, shown, checked, known))
    }

    /// One event as a timeline shows it, as it reads after its latest edit;
    /// `fresh`: as the homeserver has it now, without opening a timeline.
    pub(super) async fn one_event_item(&self, params: EventParams) -> Result<EventItem> {
        let room = self.room(&params.room_id)?;
        let id = event_id(&params.event_id)?;
        let (event, raw, shown, _, edits) = self.with_edits(&room, &id, params.fresh, None).await?;
        // Someone else's vote, as `event.raw` has it: on its own, as a pin, it
        // would tell who chose what.
        if others_vote(&raw, &self.user_id) {
            return Err(BackendError::not_found("no such event"));
        }
        // Nothing of a user the account ignores: their message cannot be
        // loaded, as the homeserver no longer gives it (a pinned message, a
        // quote in a search result).
        if let Some(sender) = event.sender()
            && self.client.is_user_ignored(&sender).await
        {
            return Err(BackendError::not_found("no such event"));
        }
        // A copy held here may not know yet what the search index does.
        let known = self.as_known_here(&room, raw.clone()).await;
        let (event, shown) = match known_copy(&raw, known) {
            Some(event) => (event, None),
            None => (event, shown),
        };
        // An edit of the account's own that the send queue holds reads as
        // in the timeline, until the edit itself is known here.
        let own = raw["sender"].as_str() == self.client.user_id().map(|user| user.as_str());
        let queued = own
            .then(|| {
                self.timelines.queued_content(
                    Some(id.as_str()),
                    raw.pointer("/unsigned/transaction_id")
                        .and_then(Value::as_str),
                    &edits,
                    false,
                )
            })
            .flatten();
        let shown = queued.or(shown);
        let edited = shown.is_some();
        self.loose_item(&room, event, shown, edited)
            .await
            .ok_or_else(|| BackendError::internal("the event cannot be shown"))
    }

    /// An event as a timeline shows it, for a list of events that is not a
    /// timeline. `shown` is the content it reads with now, that of its latest
    /// edit, when it has one (`edited`). It has no reactions or receipts, and
    /// the message it replies to is loaded with it.
    pub(super) async fn loose_item(
        &self,
        room: &matrix_sdk::Room,
        event: TimelineEvent,
        shown: Option<Value>,
        edited: bool,
    ) -> Option<EventItem> {
        let raw = raw_value(event.raw())?;
        let event_id = event.event_id()?.to_owned();
        let sender = event.sender()?;
        let ts = event
            .timestamp()
            .map(|ts| ts.0.into())
            .or_else(|| raw["origin_server_ts"].as_u64())
            .unwrap_or_default();
        let original = raw.get("content").cloned();
        let relation = original.as_ref().and_then(|c| c.get("m.relates_to"));
        let threaded = relation
            .and_then(|r| r.get("rel_type"))
            .and_then(Value::as_str)
            == Some("m.thread");
        let thread_root = relation
            .filter(|_| threaded)
            .and_then(|r| r.get("event_id"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        // In a thread, a reply to the thread's latest message that clients
        // without threads would show is no reply of its own.
        let reply_to = relation
            .filter(|r| {
                !(threaded && r.get("is_falling_back").and_then(Value::as_bool) == Some(true))
            })
            .and_then(|r| r.pointer("/m.in_reply_to/event_id"))
            .and_then(Value::as_str)
            .and_then(|id| EventId::parse(id).ok());
        let replies = raw
            .pointer("/unsigned/m.relations/m.thread/count")
            .and_then(Value::as_u64)
            .filter(|count| *count > 0);
        let unsigned = Unsigned {
            prev_content: None,
            redaction_reason: raw
                .pointer("/unsigned/redacted_because/content/reason")
                .and_then(Value::as_str)
                .map(str::to_owned),
        };
        let key_forwarder = event
            .encryption_info()
            .and_then(|info| info.forwarder.as_ref())
            .map(|forwarder| forwarder.user_id.clone());
        let content = TimelineItemContent::from_event(room, event).await?;
        let profile = Profile::load(room, &sender).await;
        let sender_name_ambiguous = profile
            .as_ref()
            .is_some_and(|profile| profile.display_name_ambiguous);
        let sender_profile = profile.map(|profile| loaded_user_ref(sender.as_str(), profile));
        let key_forwarder = match key_forwarder {
            Some(forwarder) => Some(match Profile::load(room, &forwarder).await {
                Some(profile) => loaded_user_ref(forwarder.as_str(), profile),
                None => UserRef {
                    user_id: forwarder.to_string(),
                    display_name: None,
                    avatar_url: None,
                },
            }),
            None => None,
        };
        let in_reply_to = match reply_to {
            Some(reply_to) => Some(InReplyTo {
                event_id: reply_to.to_string(),
                event: self.loose_summary(room, &reply_to).await,
            }),
            None => None,
        };
        let content_json = shown.or(original);
        Some(EventItem {
            id: event_id.to_string(),
            event_id: Some(event_id.to_string()),
            txn_id: None,
            is_own: sender == self.user_id,
            sender: sender.to_string(),
            sender_profile,
            key_forwarder,
            sender_name_ambiguous,
            ts,
            editable: false,
            edited,
            // A list of events that is not a timeline shows no earlier
            // versions.
            previous_contents: Vec::new(),
            can_reply: false,
            highlighted: false,
            matched: None,
            send_state: None,
            // Outside a timeline nobody's power is known: only the poll's
            // maker ends it, as a reply shows it.
            body: body(
                &content,
                content_json,
                unsigned,
                &PollViewer {
                    me: &self.user_id,
                    own: sender == self.user_id,
                    may_end: &|ending| ending.sender == sender,
                },
            ),
            reactions: Vec::new(),
            receipts: Vec::new(),
            in_reply_to,
            thread_root,
            thread_summary: replies.map(|count| ThreadSummary {
                count: clamp_u32(count),
                latest: Embedded::Unavailable,
            }),
            shield: None,
            gap_before: false,
            gap_after: false,
        })
    }

    /// One event of a room in brief, as a reply shows what it answers.
    async fn loose_summary(&self, room: &matrix_sdk::Room, event_id: &EventId) -> Embedded {
        // As for a reply line of a timeline (see `replies::load`): from the
        // room's event cache, else the event or, when the homeserver refuses
        // it alone, its context; with its latest edit.
        let Ok((event, edits)) = super::replies::load(room, event_id, false, None).await else {
            return Embedded::Unavailable;
        };
        // Nothing of a user the account ignores (see `replies::unless_ignored`).
        if let Some(sender) = event.sender()
            && self.client.is_user_ignored(&sender).await
        {
            return Embedded::Unavailable;
        }
        let encrypted = super::mentions::came_encrypted(&event);
        let bundled = super::mentions::bundled_edit_of(room, &event).await;
        // A copy held here may not know yet what the search index does.
        let event = match raw_value(event.raw()) {
            Some(raw) => {
                let known = self.as_known_here(room, raw.clone()).await;
                known_copy(&raw, known).unwrap_or(event)
            }
            None => event,
        };
        // What it reads after its latest edit, as v1.9.3 showed it.
        let shown = match raw_value(event.raw()) {
            Some(raw) if !super::mentions::redacted(&raw) => {
                let mut copies: Vec<Value> = edits
                    .iter()
                    .filter_map(|edit| super::mentions::edit_copy(encrypted, edit))
                    .collect();
                // The bundled one only while it is not known deleted.
                copies.extend(
                    bundled.filter(|_| raw.pointer("/unsigned/m.relations/m.replace").is_some()),
                );
                super::mentions::latest_content(&raw, &copies)
            }
            _ => None,
        };
        match summary_of(room, &self.user_id, event, shown).await {
            Some(summary) => Embedded::Ready {
                event: Box::new(summary),
            },
            None => Embedded::Unavailable,
        }
    }
}

/// One event of a room in brief, as a reply shows what it answers, reading
/// `shown` (the content of its latest edit) when it has one.
pub(super) async fn summary_of(
    room: &matrix_sdk::Room,
    me: &UserId,
    event: TimelineEvent,
    shown: Option<Value>,
) -> Option<EventSummary> {
    let event_id = event.event_id()?.to_string();
    let sender = event.sender()?;
    let ts = event.timestamp().map(|ts| ts.0.into()).unwrap_or_default();
    let raw = raw_value(event.raw()).and_then(|raw| raw.get("content").cloned());
    let content = TimelineItemContent::from_event(room, event).await?;
    let sender_profile = Profile::load(room, &sender)
        .await
        .map(|profile| loaded_user_ref(sender.as_str(), profile));
    Some(EventSummary {
        event_id: Some(event_id),
        sender: sender.to_string(),
        sender_profile,
        ts,
        body: body(
            &content,
            shown.or(raw),
            Unsigned::default(),
            &PollViewer {
                me,
                own: sender == me,
                may_end: &|ending| ending.sender == sender,
            },
        ),
        local: false,
        failed: false,
        shield: None,
    })
}

fn loaded_user_ref(user_id: &str, profile: Profile) -> UserRef {
    UserRef {
        user_id: user_id.to_owned(),
        display_name: profile.display_name,
        avatar_url: profile.avatar_url.map(|u| u.to_string()),
    }
}

/// The SDK's attachment configuration for content the UI built. A caption
/// (a `body` other than the file's name) is handed over as one; everything
/// else rides along as extra content, which the SDK merges into the event
/// without overwriting what it sets itself.
fn attachment_config(
    object: &mut serde_json::Map<String, Value>,
    filename: &str,
    thumbnail: Option<(Vec<u8>, dirac_protocol::timeline::AttachmentThumbnail)>,
) -> Result<matrix_sdk::attachment::AttachmentConfig> {
    use matrix_sdk::{
        attachment::{AttachmentConfig, Thumbnail},
        ruma::{
            UInt,
            events::room::message::{FormattedBody, TextMessageEventContent},
        },
    };

    // What the SDK writes itself; an address from the UI would be wrong.
    for key in ["url", "file"] {
        object.remove(key);
    }
    if let Some(Value::Object(info)) = object.get_mut("info") {
        for key in ["thumbnail_url", "thumbnail_file"] {
            info.remove(key);
        }
    }

    let caption = match object.get("body").and_then(Value::as_str) {
        Some(body) if body != filename => {
            let formatted = match (
                object.get("format").and_then(Value::as_str),
                object.get("formatted_body").and_then(Value::as_str),
            ) {
                (Some("org.matrix.custom.html"), Some(html)) => Some(FormattedBody::html(html)),
                _ => None,
            };
            Some(match formatted {
                Some(formatted) => TextMessageEventContent::html(body, formatted.body),
                None => TextMessageEventContent::plain(body),
            })
        }
        _ => None,
    };

    let thumbnail = match thumbnail {
        Some((data, thumbnail)) => {
            let size = UInt::new(data.len() as u64)
                .ok_or_else(|| BackendError::bad_request("the thumbnail is too large"))?;
            Some(Thumbnail {
                content_type: thumbnail
                    .mime_type
                    .parse()
                    .map_err(|_| BackendError::bad_request("the thumbnail's media type"))?,
                width: thumbnail.width.into(),
                height: thumbnail.height.into(),
                size,
                data,
            })
        }
        None => None,
    };

    Ok(AttachmentConfig {
        thumbnail,
        caption,
        extra_content: Some(std::mem::take(object)),
        ..Default::default()
    })
}

/// Whether it needs the user to go on.
fn gave_up(state: &EventSendState) -> bool {
    matches!(
        state,
        EventSendState::SendingFailed {
            is_recoverable: false,
            ..
        }
    )
}

/// The content of an edit that gives the event `target` the new `content`.
/// `mentions`: those the edit itself names, if not the content's.
pub(super) fn replacement_of(
    content: &Value,
    target: &str,
    mentions: Option<Value>,
) -> Result<Value> {
    // The top level of a replacement is what clients without edit support
    // show.
    let mut replacement = content.clone();
    let object = replacement
        .as_object_mut()
        .ok_or_else(|| BackendError::bad_request("the content must be an object"))?;
    for key in ["body", "formatted_body"] {
        if let Some(Value::String(text)) = object.get_mut(key) {
            *text = format!("* {text}");
        }
    }
    if let Some(mentions) = mentions {
        object.insert("m.mentions".to_owned(), mentions);
    }
    object.insert("m.new_content".to_owned(), content.clone());
    object.insert(
        "m.relates_to".to_owned(),
        json!({ "rel_type": "m.replace", "event_id": target }),
    );
    Ok(replacement)
}

/// What of the item the user sends again or takes back: the message, or
/// once it was sent, its edit.
fn unsent_of(item: &EventTimelineItem) -> SendTarget {
    if item.is_local_echo() {
        SendTarget::Event
    } else {
        SendTarget::Edit
    }
}

/// Whether `timeline.cancelEdit` canceled an edit, for the edit to look at
/// while it waits and right before it sends.
struct EditCancel(Option<watch::Receiver<bool>>);

impl EditCancel {
    fn cancelled_error() -> BackendError {
        BackendError::new(ErrorCode::Cancelled, "the edit was canceled")
    }

    /// Fails `cancelled` once the edit was canceled.
    fn check(&self) -> Result<()> {
        match &self.0 {
            Some(cancel) if *cancel.borrow() => Err(Self::cancelled_error()),
            _ => Ok(()),
        }
    }

    /// Runs `wait` unless the edit is canceled first, or meanwhile.
    async fn unless<T>(&self, wait: impl Future<Output = Result<T>>) -> Result<T> {
        self.check()?;
        let Some(mut cancel) = self.0.clone() else {
            return wait.await;
        };
        let cancelled = async move {
            if cancel.wait_for(|cancelled| *cancelled).await.is_err() {
                // No one can cancel it any more.
                std::future::pending::<()>().await;
            }
        };
        tokio::select! {
            result = wait => result,
            () = cancelled => Err(Self::cancelled_error()),
        }
    }
}

/// The event `known` stands for, where it differs from the copy `raw` it
/// was made of (`Active::as_known_here`): `None` where it does not.
pub(super) fn known_copy(raw: &Value, known: Value) -> Option<TimelineEvent> {
    if *raw == known {
        return None;
    }
    let json = serde_json::value::to_raw_value(&known).ok()?;
    Some(TimelineEvent::from_plaintext(
        matrix_sdk::ruma::serde::Raw::from_json(json),
    ))
}

/// What the queue announced of the event just queued under `txn_id`: what
/// its local echo shows. Announcements that came too fast to be kept are
/// passed over, and the event is looked for among the later ones.
fn announced_content(
    updates: &mut broadcast::Receiver<RoomSendQueueUpdate>,
    txn_id: &TransactionId,
) -> Option<Value> {
    let mut content = None;
    loop {
        match updates.try_recv() {
            Ok(RoomSendQueueUpdate::NewLocalEvent(echo)) if echo.transaction_id == txn_id => {
                content = super::send_queue::echo_content(&echo).or(content);
            }
            Ok(_) | Err(TryRecvError::Lagged(_)) => {}
            Err(TryRecvError::Empty | TryRecvError::Closed) => return content,
        }
    }
}

/// Whether a timeline's page did not come because the connection to the
/// homeserver dropped before its answer ([`crate::error::dropped`]).
fn pagination_dropped(error: &matrix_sdk_ui::timeline::Error) -> bool {
    crate::error::timeline_sdk_error(error).is_some_and(crate::error::dropped_sdk)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_backends_give_no_timeline_the_same_number() {
        let (one, other) = (Timelines::default(), Timelines::default());
        let first = one.numbers.first();
        let given: Vec<u64> = (0..3).map(|_| one.numbers.next()).collect();
        assert_eq!(given, [first, first + 1, first + 2]);
        assert!(!given.contains(&other.numbers.next()));
    }

    mod kept {
        use matrix_sdk::{
            ruma::{OwnedRoomId, RoomId},
            test_utils::mocks::MatrixMockServer,
        };
        use matrix_sdk_ui::timeline::TimelineBuilder;
        use tokio::sync::{Notify, Semaphore};

        use super::*;

        /// Records every set of subscribed rooms; with `hold` armed, the
        /// next set waits until it is let go.
        #[derive(Default)]
        struct Recorder {
            sets: Mutex<Vec<Vec<OwnedRoomId>>>,
            hold: Mutex<Option<Arc<Semaphore>>>,
            entered: Notify,
        }

        impl Subscriptions for Recorder {
            fn set<'a>(&'a self, rooms: &'a [&'a RoomId]) -> matrix_sdk::BoxFuture<'a, ()> {
                Box::pin(async move {
                    let hold = self.hold.lock().unwrap().take();
                    if let Some(hold) = hold {
                        self.entered.notify_one();
                        drop(hold.acquire().await.unwrap());
                    }
                    self.sets
                        .lock()
                        .unwrap()
                        .push(rooms.iter().map(|room| (*room).to_owned()).collect());
                })
            }
        }

        impl Recorder {
            fn last(&self) -> Vec<OwnedRoomId> {
                self.sets
                    .lock()
                    .unwrap()
                    .last()
                    .cloned()
                    .unwrap_or_default()
            }
        }

        struct Rooms {
            _server: MatrixMockServer,
            rooms: Vec<matrix_sdk::Room>,
        }

        async fn rooms(count: usize) -> Rooms {
            let server = MatrixMockServer::new().await;
            let client = server.client_builder().build().await;
            let mut rooms = Vec::new();
            for i in 0..count {
                let room_id = OwnedRoomId::try_from(format!("!room{i}:example.org")).unwrap();
                let room = crate::account::fake::sync_joined_room(&server, &client, &room_id).await;
                rooms.push(room);
            }
            Rooms {
                _server: server,
                rooms,
            }
        }

        async fn build(room: &matrix_sdk::Room) -> Arc<SdkTimeline> {
            Arc::new(TimelineBuilder::new(room).build().await.unwrap())
        }

        fn key(room: &matrix_sdk::Room) -> Key {
            Key {
                room_id: room.room_id().to_owned(),
                focus: Focus::Live,
                show_hidden: false,
            }
        }

        async fn kept_rooms(timelines: &Timelines) -> Vec<OwnedRoomId> {
            timelines
                .built
                .lock()
                .await
                .iter()
                .map(|(key, ..)| key.room_id.clone())
                .collect()
        }

        /// Timelines nothing shows stay built, as many as [`KEPT`] on every
        /// system, and a closed one opens again with the same items: the
        /// rooms recently open, and those warmed, open at once.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn closed_timelines_stay_built() {
            assert_eq!(KEPT, 16);
            let rooms = rooms(KEPT + 1).await;
            let timelines = Timelines::default();
            let subscriptions = Recorder::default();
            for room in &rooms.rooms {
                let timeline = build(room).await;
                timelines
                    .keep_built(key(room), timeline, None, &subscriptions)
                    .await;
            }
            let kept = kept_rooms(&timelines).await;
            assert_eq!(kept.len(), KEPT);
            // The least recently used went.
            assert!(!kept.contains(&rooms.rooms[0].room_id().to_owned()));
            assert_eq!(subscriptions.last().len(), KEPT);
        }

        /// The rooms readied after startup are subscribed to in one go: the
        /// timelines built for them after that change nothing, so the sync
        /// request that waits for news is ended once, not for each of them.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn expected_rooms_are_subscribed_to_at_once() {
            let rooms = rooms(4).await;
            let ids: Vec<_> = (rooms.rooms.iter())
                .map(|room| room.room_id().to_owned())
                .collect();
            let timelines = Timelines::default();
            let subscriptions = Recorder::default();
            // The room on screen, then three expected.
            let open = build(&rooms.rooms[0]).await;
            timelines
                .keep_built(key(&rooms.rooms[0]), open, None, &subscriptions)
                .await;
            timelines
                .expect_rooms(ids[1..].to_vec(), &subscriptions)
                .await;
            assert_eq!(subscriptions.last(), ids);
            for room in &rooms.rooms[1..3] {
                let timeline = build(room).await;
                timelines
                    .keep_built(key(room), timeline, None, &subscriptions)
                    .await;
                assert_eq!(subscriptions.last(), ids);
            }

            // The last one was left: it goes with the next change. The ones
            // built stay for their timelines only.
            timelines.expect_no_more(&ids[3]);
            timelines.built.lock().await.pop_back();
            let timeline = build(&rooms.rooms[1]).await;
            let shown_with_hidden = Key {
                show_hidden: true,
                ..key(&rooms.rooms[1])
            };
            timelines
                .keep_built(shown_with_hidden, timeline, Some(true), &subscriptions)
                .await;
            assert_eq!(subscriptions.last(), ids[..2]);
        }

        /// Under the system's memory pressure, only timelines no screen can
        /// be showing go: never one a stream holds, one used in the last
        /// moments (a stream closed to be opened again at once), or one
        /// whose stream ended with its page's connection (the page opens it
        /// again once it has connected again).
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn pressure_takes_only_what_no_screen_can_show() {
            let rooms = rooms(4).await;
            let timelines = Timelines::default();
            let subscriptions = Recorder::default();
            let mut held = Vec::new();
            for room in &rooms.rooms {
                let timeline = build(room).await;
                held.push(
                    timelines
                        .keep_built(key(room), timeline, None, &subscriptions)
                        .await,
                );
            }
            let long_ago = now_ms() - RECONNECT_MS / 2;
            // 0: idle long, closed by its page. 1: held by a stream.
            // 2: closed by its page a moment ago. 3: its connection ended.
            *held[0].1.lock().unwrap() = LastUse {
                at: long_ago,
                connection_ended: false,
            };
            *held[1].1.lock().unwrap() = LastUse {
                at: long_ago,
                connection_ended: false,
            };
            *held[3].1.lock().unwrap() = LastUse {
                at: long_ago,
                connection_ended: true,
            };
            let stream = held.remove(1);
            drop(held);
            timelines.release_under_pressure(&subscriptions).await;
            let kept = kept_rooms(&timelines).await;
            let id = |i: usize| rooms.rooms[i].room_id().to_owned();
            assert_eq!(kept, vec![id(1), id(2), id(3)]);
            assert_eq!(subscriptions.last(), vec![id(1), id(2), id(3)]);
            drop(stream);

            // Hiding the app is no pressure: nothing calls this for it, and
            // the rule itself keeps every recent timeline.
            assert!(!LastUse::now().may_go_under_pressure(now_ms()));
            let ended = LastUse {
                at: 0,
                connection_ended: true,
            };
            assert!(!ended.may_go_under_pressure(RECONNECT_MS - 1));
            assert!(ended.may_go_under_pressure(RECONNECT_MS));
        }

        /// A timeline built while the pressure's release sets the
        /// subscriptions keeps its own: the release sets them with the
        /// timelines locked, so the build's set comes after it.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn a_timeline_built_during_a_release_keeps_its_subscription() {
            let rooms = rooms(2).await;
            let timelines = Arc::new(Timelines::default());
            let subscriptions = Arc::new(Recorder::default());
            let first = build(&rooms.rooms[0]).await;
            let (_, used) = timelines
                .keep_built(key(&rooms.rooms[0]), first, None, &*subscriptions)
                .await;
            used.lock().unwrap().at = 0;

            let gate = Arc::new(Semaphore::new(0));
            *subscriptions.hold.lock().unwrap() = Some(gate.clone());
            let entered = subscriptions.entered.notified();
            let release = tokio::spawn({
                let timelines = timelines.clone();
                let subscriptions = subscriptions.clone();
                async move { timelines.release_under_pressure(&*subscriptions).await }
            });
            entered.await;
            let second = build(&rooms.rooms[1]).await;
            let building = tokio::spawn({
                let timelines = timelines.clone();
                let subscriptions = subscriptions.clone();
                let key = key(&rooms.rooms[1]);
                async move {
                    drop(
                        timelines
                            .keep_built(key, second, None, &*subscriptions)
                            .await,
                    );
                }
            });
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            gate.add_permits(1);
            release.await.unwrap();
            building.await.unwrap();
            let id = rooms.rooms[1].room_id().to_owned();
            assert_eq!(kept_rooms(&timelines).await, vec![id.clone()]);
            assert_eq!(subscriptions.last(), vec![id]);
        }
    }

    /// The content of an event just queued is found although the queue
    /// announced more than its channel holds before anyone listened.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_queued_event_is_found_behind_missed_announcements() {
        const HALL: &str = "!hall:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|received| {
            (received.method == "POST" && received.path.contains("/join"))
                .then(|| (200, json!({ "room_id": HALL })))
        })
        .await;
        let room = active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        let queue = room.send_queue();
        queue.set_enabled(false);
        let (_, mut updates) = queue.subscribe().await.expect("read");
        let mut last = None;
        for number in 0..40 {
            let content = RoomMessageEventContent::text_plain(format!("word {number}"));
            last = Some(queue.send(content.into()).await.expect("queued"));
        }
        let last = last.expect("some were queued");
        let content = announced_content(&mut updates, last.transaction_id()).expect("announced");
        assert_eq!(content["body"], "word 39");
        // All were read.
        assert!(announced_content(&mut updates, last.transaction_id()).is_none());
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_page_whose_connection_dropped_is_asked_again() {
        use std::sync::Arc;

        use matrix_sdk::{HttpError, event_cache::EventCacheError, paginators::PaginatorError};
        use matrix_sdk_ui::timeline::{Error, PaginationError};
        async fn sdk() -> Arc<matrix_sdk::Error> {
            let error = crate::error::a_dropped_connection().await;
            Arc::new(matrix_sdk::Error::Http(Box::new(HttpError::Reqwest(error))))
        }
        // A live timeline's page, as the event cache gives it: dropped, and
        // said in words once it is given up on.
        let live = Error::EventCacheError(EventCacheError::PaginationError(sdk().await));
        assert!(pagination_dropped(&live));
        let said =
            crate::error::Context::context(Err::<(), _>(live), "loading more events").unwrap_err();
        assert_eq!(said.code, dirac_protocol::ErrorCode::Network);
        assert_eq!(
            said.message,
            format!("loading more events: {}", crate::error::CONNECTION_LOST)
        );
        assert!(pagination_dropped(&Error::PaginationError(
            PaginationError::EventCache(EventCacheError::PaginationError(sdk().await))
        )));
        assert!(pagination_dropped(&Error::PaginationError(
            PaginationError::Pagination(PaginatorError::SdkError(sdk().await))
        )));
        // What the homeserver answered stands.
        assert!(!pagination_dropped(&Error::PaginationError(
            PaginationError::EventCache(EventCacheError::PaginationError(Arc::new(
                matrix_sdk::Error::Http(Box::new(HttpError::RefreshedNotReplayed))
            )))
        )));
        assert!(!pagination_dropped(&Error::PaginationError(
            PaginationError::NotSupported
        )));
    }

    #[test]
    fn a_read_stops_at_the_seen_event() {
        let id = |s: &str| OwnedEventId::try_from(s).unwrap();
        let shown = [id("$a:x.test"), id("$b:x.test"), id("$c:x.test")];
        // An event shown after the seen one stays unread.
        assert_eq!(
            read_target(&shown, Some(id("$c:x.test")), &id("$b:x.test")),
            Some(id("$b:x.test"))
        );
        // Events without an item after the newest shown one are read with it.
        assert_eq!(
            read_target(&shown, Some(id("$reaction:x.test")), &id("$c:x.test")),
            Some(id("$reaction:x.test"))
        );
        assert_eq!(
            read_target(&shown, None, &id("$c:x.test")),
            Some(id("$c:x.test"))
        );
        // An event the timeline does not have is not read.
        assert_eq!(
            read_target(&shown, Some(id("$c:x.test")), &id("$z:x.test")),
            None
        );
    }

    fn group(key: &str, times: &[u64]) -> ReactionGroup {
        ReactionGroup {
            key: key.to_owned(),
            senders: times
                .iter()
                .enumerate()
                .map(|(index, ts)| ReactionSender {
                    user_id: format!("@user{index}:example.org"),
                    ts: *ts,
                    pending: false,
                })
                .collect(),
            shortcode: None,
        }
    }

    fn keys(groups: &[ReactionGroup]) -> Vec<&str> {
        groups.iter().map(|g| g.key.as_str()).collect()
    }

    #[test]
    fn reactions_are_shown_by_count_then_by_who_reached_it_first() {
        // A, B, B, A: B reached two first.
        let groups = shown_order(vec![group("A", &[1, 4]), group("B", &[2, 3])]);
        assert_eq!(keys(&groups), ["B", "A"]);
        // One each: who came first.
        let groups = shown_order(vec![group("A", &[2]), group("B", &[1])]);
        assert_eq!(keys(&groups), ["B", "A"]);
        // The most given first, whenever it was given.
        let groups = shown_order(vec![group("A", &[1]), group("B", &[2, 3])]);
        assert_eq!(keys(&groups), ["B", "A"]);
    }

    #[test]
    fn the_order_does_not_depend_on_how_the_groups_arrive() {
        let one = shown_order(vec![
            group("A", &[1, 4]),
            group("B", &[2, 3]),
            group("C", &[5]),
        ]);
        let other = shown_order(vec![
            group("C", &[5]),
            group("B", &[2, 3]),
            group("A", &[1, 4]),
        ]);
        assert_eq!(keys(&one), keys(&other));
    }

    #[test]
    fn an_undecryptable_reply_is_in_the_thread_its_cleartext_relation_names() {
        let encrypted = json!({
            "type": "m.room.encrypted",
            "event_id": "$cipher-reply",
            "content": {
                "algorithm": "m.megolm.v1.aes-sha2",
                "ciphertext": "AwgAEnAbogus",
                "session_id": "made-up-session",
                "m.relates_to": {
                    "rel_type": "m.thread",
                    "event_id": "$thread-root",
                    "is_falling_back": true,
                    "m.in_reply_to": { "event_id": "$earlier" },
                },
            },
        });
        assert_eq!(
            cleartext_thread(&encrypted).as_deref(),
            Some("$thread-root")
        );
        let reply = json!({ "content": { "m.relates_to": {
            "m.in_reply_to": { "event_id": "$thread-root" },
        } } });
        assert_eq!(cleartext_thread(&reply), None);
        let edit = json!({ "content": { "m.relates_to": {
            "rel_type": "m.replace",
            "event_id": "$thread-root",
        } } });
        assert_eq!(cleartext_thread(&edit), None);
    }

    #[test]
    fn a_poll_end_counts_by_the_power_levels_it_was_first_shown_under() {
        use matrix_sdk::ruma::{
            MilliSecondsSinceUnixEpoch, events::room::power_levels::RoomPowerLevelsEventContent,
            owned_event_id, owned_room_id, owned_user_id, room_version_rules::AuthorizationRules,
            uint, user_id,
        };
        // Marks with `moderator` at 50, where removing others' messages takes
        // 50; `None` while the room's power levels are not known.
        let marks = |moderator: Option<&str>| Marks {
            rules: Arc::default(),
            room_id: owned_room_id!("!polls:example.org"),
            user_id: owned_user_id!("@me:example.org"),
            name: None,
            power: moderator.map(|moderator| {
                let content: RoomPowerLevelsEventContent =
                    serde_json::from_value(json!({ "users": { moderator: 50 } })).unwrap();
                Arc::new(
                    matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels::new(
                        content.into(),
                        &AuthorizationRules::V1,
                        std::iter::empty(),
                    ),
                )
            }),
        };
        let unknown = marks(None);
        let grace_moderates = marks(Some("@grace:example.org"));
        let nobody_moderates = marks(Some("@nobody:example.org"));
        let ending = |sender: &str, event_id: Option<OwnedEventId>| PollEnding {
            sender: sender.try_into().unwrap(),
            timestamp: MilliSecondsSinceUnixEpoch(uint!(1)),
            event_id,
            local: false,
        };
        let creator = user_id!("@alice:example.org");
        let timelines = Timelines::default();

        // An end shown while Grace may not end the poll keeps not counting
        // once she may: a promotion doesn't close the poll. It is decided only
        // once the power levels are known.
        let before = ending("@grace:example.org", Some(owned_event_id!("$before")));
        assert!(!timelines.end_counts(&before, creator, &unknown));
        assert!(!timelines.end_counts(&before, creator, &nobody_moderates));
        assert!(!timelines.end_counts(&before, creator, &grace_moderates));

        // One shown while she may keeps counting: a demotion doesn't open the
        // poll again.
        let after = ending("@grace:example.org", Some(owned_event_id!("$after")));
        assert!(timelines.end_counts(&after, creator, &grace_moderates));
        assert!(timelines.end_counts(&after, creator, &nobody_moderates));

        // The creator's ends always count; an end of ours the homeserver
        // hasn't acknowledged is judged by the power levels of the moment.
        let own = ending("@alice:example.org", Some(owned_event_id!("$own")));
        assert!(timelines.end_counts(&own, creator, &unknown));
        let unsent = ending("@grace:example.org", None);
        assert!(timelines.end_counts(&unsent, creator, &grace_moderates));
        assert!(!timelines.end_counts(&unsent, creator, &nobody_moderates));
    }

    #[test]
    fn a_poll_s_references_are_loaded_again_for_votes_unreadable_when_followed_again() {
        use PollReferences::{Complete, Incomplete, Loading, NotLoaded};
        // Shown for the first time: loaded once.
        assert_eq!(references_to_load(NotLoaded, 0, LoadOn::Shown), Some(false));
        assert_eq!(references_to_load(Complete, 2, LoadOn::Shown), None);
        // Keys arrived: again where some couldn't be decrypted, also while
        // they are being loaded.
        assert_eq!(references_to_load(Complete, 2, LoadOn::Keys), Some(true));
        assert_eq!(references_to_load(Loading, 1, LoadOn::Keys), Some(true));
        assert_eq!(references_to_load(Complete, 0, LoadOn::Keys), None);
        // A timeline followed again, kept while keys may have arrived.
        assert_eq!(
            references_to_load(NotLoaded, 0, LoadOn::Subscribed),
            Some(false)
        );
        assert_eq!(
            references_to_load(Complete, 1, LoadOn::Subscribed),
            Some(true)
        );
        assert_eq!(
            references_to_load(Incomplete, 1, LoadOn::Subscribed),
            Some(true)
        );
        assert_eq!(references_to_load(Complete, 0, LoadOn::Subscribed), None);
    }

    #[test]
    fn a_vote_is_given_out_on_its_own_only_to_whoever_cast_it() {
        use matrix_sdk::ruma::user_id;
        let vote = |event_type: &str| json!({ "type": event_type, "sender": "@grace:example.org", "content": {} });
        let grace = user_id!("@grace:example.org");
        let frank = user_id!("@frank:example.org");
        for event_type in ["org.matrix.msc3381.poll.response", "m.poll.response"] {
            assert!(others_vote(&vote(event_type), frank));
            assert!(!others_vote(&vote(event_type), grace));
        }
        assert!(!others_vote(&vote("m.room.message"), frank));
        assert!(!others_vote(&vote("org.matrix.msc3381.poll.start"), frank));
    }

    #[test]
    fn a_caption_is_a_body_other_than_the_file_name() {
        let mut content = json!({
            "msgtype": "m.image",
            "body": "look",
            "format": "org.matrix.custom.html",
            "formatted_body": "<b>look</b>",
            "filename": "cat.png",
            "url": "mxc://example.org/stale",
            "info": { "w": 3, "h": 2, "thumbnail_url": "mxc://example.org/old" },
            "page.spoiler": true,
        });
        let config = attachment_config(content.as_object_mut().unwrap(), "cat.png", None).unwrap();
        let caption = config.caption.unwrap();
        assert_eq!(caption.body, "look");
        assert_eq!(caption.formatted.unwrap().body, "<b>look</b>");
        let extra = Value::Object(config.extra_content.unwrap());
        // Addresses are the SDK's to write; the rest goes along.
        assert!(extra.get("url").is_none());
        assert!(extra["info"].get("thumbnail_url").is_none());
        assert_eq!(extra["info"]["w"], 3);
        assert_eq!(extra["page.spoiler"], true);

        let mut plain = json!({ "msgtype": "m.file", "body": "notes.txt" });
        let config = attachment_config(plain.as_object_mut().unwrap(), "notes.txt", None).unwrap();
        assert!(config.caption.is_none());
    }
}
