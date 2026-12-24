//! The events that replies answer, for the reply lines whose event the
//! timeline does not hold.
//!
//! The SDK's timeline fills a reply's line from its own items: the event
//! replied to when it is loaded, as it is loaded, edited, redacted or
//! decrypted there (`Changed for Dirac` in the fork). Every other one, such
//! as a reply to a message older than all the timeline loaded, is resolved
//! here, once per room and event for the whole account, whichever timelines
//! show it: from the room's event cache, else from the homeserver (the event,
//! and its context when the homeserver refuses the event alone, which is how
//! the timeline jumps to it), with its latest edit as v1.9.3 showed it.
//!
//! A few events are fetched at a time, the ones asked for last first. A
//! fetch the homeserver did not answer (a rate limit, an error of its own, no
//! connection) is tried again after the delay it asks for, else after a
//! growing pause, without holding a place meanwhile; the line shows its
//! placeholder until then. Only an event the homeserver says it does not
//! have or will not give is shown as failed. An event is fetched only while
//! a timeline shows a reply to it, in a room the account is in; a timeline
//! closed, the room left or the account signed out ends its fetch.
//!
//! What was resolved stays right: a redaction of the event shows it deleted,
//! also when it arrives while the event is being fetched; an edit of it
//! fetches it again; one that could not be decrypted is decrypted again when
//! a key for its room arrives, also one that arrived while it was fetched,
//! and one with an edit that could not be is read again with that edit's key,
//! without asking for it.
//! An event resolved and no longer shown is kept for a while (the most
//! recent 512), and the account goes on listening for its edits and its
//! redaction. Shown again, one the homeserver gave is not asked for again
//! unless a sync skipped events of its room since. One from this device's
//! cache and one the homeserver did not give are read again when they are
//! shown again after a minute.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex, Weak},
    time::Duration,
};

use dirac_protocol::timeline::{Embedded, EventBody, EventSummary};
use futures_util::{
    StreamExt,
    future::{AbortHandle, Abortable},
    stream::FuturesUnordered,
};
use matrix_sdk::{
    Client, Room, RoomState,
    config::RequestConfig,
    deserialized_responses::TimelineEvent,
    event_handler::EventHandlerHandle,
    room::MismatchedEventError,
    ruma::{
        EventId, OwnedEventId, OwnedRoomId, OwnedUserId, RoomId, UserId,
        api::{
            FeatureFlag,
            error::{ErrorKind, RetryAfter},
        },
        events::{
            relation::RelationType,
            room::{
                encrypted::{
                    OriginalSyncRoomEncryptedEvent, Relation as EncryptedRelation,
                    SyncRoomEncryptedEvent,
                },
                member::{MembershipState, SyncRoomMemberEvent},
                message::{Relation, SyncRoomMessageEvent},
                redaction::SyncRoomRedactionEvent,
            },
        },
        time::Instant,
        uint,
    },
    sleep::sleep,
};
use serde_json::Value;
use tokio::sync::{Notify, broadcast, mpsc, watch};

use crate::util::{in_own_task, raw_value};

/// An event replied to, by its room.
pub(super) type Target = (OwnedRoomId, OwnedEventId);

const ENCRYPTED: &str = "m.room.encrypted";

/// How many events an account fetches at once.
const AT_ONCE: usize = 3;

/// The pause before a failed fetch is tried again, doubled after each failure
/// up to `LONGEST_PAUSE`, unless the homeserver names one.
const FIRST_PAUSE: Duration = Duration::from_secs(1);
const LONGEST_PAUSE: Duration = Duration::from_secs(60);

/// The longest wait a homeserver is granted, as for every other request that
/// it limits.
const LONGEST_ASKED: Duration = Duration::from_secs(10 * 60);

/// How often a failure that is not the homeserver's answer (this device's
/// store, its crypto) is tried before the event counts as failed.
const LOCAL_ATTEMPTS: u32 = 5;

/// How many events resolved and no longer shown are kept.
const KEPT: usize = 512;

/// After how long an event kept is read again when it is shown again, unless
/// nothing of it can have been missed (`Entry::settled`).
const RECHECK_AFTER: Duration = Duration::from_secs(60);

/// The users the account ignores now, as its last sync said.
pub(super) fn ignored_now(client: &Client) -> Vec<OwnedUserId> {
    client.subscribe_to_ignore_user_list_changes().get()
}

/// What a quote shows of an event: nothing of a user the account ignores,
/// neither name nor words, as v1.9.3 showed a reply to such a user's
/// message: one that could not be loaded. It shows again once the user is
/// no longer ignored.
pub(super) fn unless_ignored(embedded: Embedded, ignored: &[OwnedUserId]) -> Embedded {
    match &embedded {
        Embedded::Ready { event } if ignored.iter().any(|user| user.as_str() == event.sender) => {
            Embedded::Unavailable
        }
        _ => embedded,
    }
}

/// What a reply line shows of an event.
#[derive(Clone, Debug, PartialEq)]
enum Shown {
    Loading,
    Ready(Box<EventSummary>),
    /// The homeserver does not have it, will not give it, or the timeline
    /// cannot show it.
    Gone,
}

/// An event as fetched, kept while it or an edit of it cannot be decrypted:
/// with the key it is read again without asking for it.
#[derive(Clone)]
pub(super) struct Sealed {
    event: TimelineEvent,
    /// Its edits, decrypted or not.
    edits: Vec<Value>,
    /// The sessions of those that cannot be decrypted.
    sessions: HashSet<String>,
}

impl Sealed {
    /// Whether keys of its room, among them those of `sessions`, may make
    /// more of it readable.
    fn opens_with(&self, sessions: Option<&HashSet<String>>) -> bool {
        self.event.kind.is_utd()
            || sessions.is_none_or(|arrived| !arrived.is_disjoint(&self.sessions))
    }

    fn has_edit(&self, event_id: &EventId) -> bool {
        self.edits
            .iter()
            .any(|edit| edit["event_id"] == event_id.as_str())
    }
}

struct Entry {
    shown: Shown,
    /// The edit what is shown reads after.
    edit: Option<OwnedEventId>,
    /// The event as fetched, while it or an edit of it cannot be decrypted.
    sealed: Option<Box<Sealed>>,
    /// The timelines that show a reply to it.
    waiters: usize,
    /// The fetch running for it.
    running: Option<Running>,
    /// A redaction of it was seen, with its reason.
    redacted: Option<Option<String>>,
    /// Waiting to be fetched.
    queued: bool,
    failures: u32,
    not_before: Option<Instant>,
    resolved_at: Option<Instant>,
    /// The homeserver gave the event with its latest edit: the room's newest
    /// gap then (`Room::members_gap_at`). Until it has another, whatever
    /// changes the event is heard.
    settled: Option<u64>,
    /// When it was last asked for, for keeping the most recent.
    used: u64,
}

impl Entry {
    fn new(used: u64) -> Self {
        Self {
            shown: Shown::Loading,
            edit: None,
            sealed: None,
            waiters: 0,
            running: None,
            redacted: None,
            queued: false,
            failures: 0,
            not_before: None,
            resolved_at: None,
            settled: None,
            used,
        }
    }
}

struct Running {
    abort: AbortHandle,
    /// The room's key generation when the fetch started.
    keys: u64,
    /// The sessions of the room that keys arrived for since.
    sessions: HashSet<String>,
    /// The event was edited while it was fetched: what the fetch brings is
    /// already old.
    outdated: bool,
}

#[derive(Default)]
struct State {
    entries: HashMap<Target, Entry>,
    /// The events to fetch, the next first.
    queue: VecDeque<Target>,
    /// No fetch starts before then: the homeserver asked to wait.
    paused_until: Option<Instant>,
    /// How many times keys arrived for each room.
    keys: HashMap<OwnedRoomId, u64>,
    /// The rooms the account was last heard to have left: a membership event
    /// of its own changes what is shown only when it joins or leaves.
    left: HashSet<OwnedRoomId>,
    started: bool,
    clock: u64,
}

impl State {
    fn push_front(&mut self, target: &Target) {
        if let Some(entry) = self.entries.get_mut(target)
            && !entry.queued
            && entry.running.is_none()
        {
            entry.queued = true;
            self.queue.push_front(target.clone());
        }
    }

    fn push_back(&mut self, target: &Target) {
        if let Some(entry) = self.entries.get_mut(target)
            && !entry.queued
            && entry.running.is_none()
        {
            entry.queued = true;
            self.queue.push_back(target.clone());
        }
    }

    /// Forgets the least recently asked events no timeline shows, beyond
    /// `KEPT`.
    fn trim(&mut self) {
        let unused = self
            .entries
            .values()
            .filter(|entry| entry.waiters == 0)
            .count();
        if unused <= KEPT {
            return;
        }
        let mut idle: Vec<(u64, Target)> = self
            .entries
            .iter()
            .filter(|(_, entry)| entry.waiters == 0 && entry.running.is_none())
            .map(|(target, entry)| (entry.used, target.clone()))
            .collect();
        idle.sort();
        for (_, target) in idle.into_iter().take(unused - KEPT) {
            self.entries.remove(&target);
        }
        // Key arrivals are counted only for rooms with an event kept.
        let rooms: HashSet<&OwnedRoomId> = self.entries.keys().map(|(room, _)| room).collect();
        self.keys.retain(|room, _| rooms.contains(room));
    }
}

struct Inner {
    state: Mutex<State>,
    wake: Arc<Notify>,
    changed: broadcast::Sender<Target>,
    /// Dropped with the account: its worker ends, and its fetches with it.
    _stop: watch::Sender<()>,
    stop: watch::Receiver<()>,
    /// The account's search index, for what this device knows deleted
    /// beyond the SDK's copies (see `search::known_here`).
    search: Mutex<Weak<super::search::SearchIndex>>,
}

/// The account's resolution of the events replies answer.
pub(crate) struct Replies {
    inner: Arc<Inner>,
}

impl Default for Replies {
    fn default() -> Self {
        let (stop_tx, stop) = watch::channel(());
        Self {
            inner: Arc::new(Inner {
                state: Mutex::default(),
                wake: Arc::default(),
                changed: broadcast::channel(256).0,
                _stop: stop_tx,
                stop,
                search: Mutex::new(Weak::new()),
            }),
        }
    }
}

/// What one timeline stream asked for. Dropped with the stream: what no
/// other timeline shows is no longer fetched.
pub(super) struct Interest {
    inner: Weak<Inner>,
    targets: HashSet<Target>,
}

impl Drop for Interest {
    fn drop(&mut self) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let mut state = inner.state.lock().unwrap();
        for target in self.targets.drain() {
            let Some(entry) = state.entries.get_mut(&target) else {
                continue;
            };
            entry.waiters = entry.waiters.saturating_sub(1);
            if entry.waiters > 0 {
                continue;
            }
            if let Some(running) = entry.running.take() {
                running.abort.abort();
            }
            if entry.shown == Shown::Loading {
                state.entries.remove(&target);
            }
        }
        state.trim();
        drop(state);
        // An idle worker hears of it, and ends when nothing is kept.
        inner.wake.notify_one();
    }
}

impl Replies {
    pub(super) fn interest(&self) -> Interest {
        Interest {
            inner: Arc::downgrade(&self.inner),
            targets: HashSet::new(),
        }
    }

    /// Gives the resolver the account's search index: what it knows deleted
    /// is applied to every event resolved, as to any other reader's.
    pub(super) fn know_deletions(&self, search: &Arc<super::search::SearchIndex>) {
        *self.inner.search.lock().unwrap() = Arc::downgrade(search);
    }

    /// The changes of what is shown of events, by room and event.
    pub(super) fn subscribe(&self) -> broadcast::Receiver<Target> {
        self.inner.changed.subscribe()
    }

    /// The timeline of `interest` shows replies to `shown` of `room_id` now
    /// and to no other: the ones it no longer shows (removed rows, a reset,
    /// a line the timeline itself filled since) are let go, as when the
    /// stream closes.
    pub(super) fn keep_only(
        &self,
        interest: &mut Interest,
        room_id: &RoomId,
        shown: &HashSet<OwnedEventId>,
    ) {
        let gone: Vec<Target> = interest
            .targets
            .iter()
            .filter(|(room, event)| room == room_id && !shown.contains(event))
            .cloned()
            .collect();
        if gone.is_empty() {
            return;
        }
        let mut state = self.inner.state.lock().unwrap();
        for target in gone {
            interest.targets.remove(&target);
            let Some(entry) = state.entries.get_mut(&target) else {
                continue;
            };
            entry.waiters = entry.waiters.saturating_sub(1);
            if entry.waiters > 0 {
                continue;
            }
            if let Some(running) = entry.running.take() {
                running.abort.abort();
            }
            if entry.shown == Shown::Loading {
                state.entries.remove(&target);
            }
        }
        // Queued ones are skipped when their turn comes.
        state.trim();
        drop(state);
        self.inner.wake.notify_one();
    }

    /// What a reply line shows of `event_id` of `room_id` now.
    pub(super) fn shown(&self, room_id: &RoomId, event_id: &EventId) -> Embedded {
        let state = self.inner.state.lock().unwrap();
        match state
            .entries
            .get(&(room_id.to_owned(), event_id.to_owned()))
            .map(|entry| &entry.shown)
        {
            Some(Shown::Ready(summary)) => Embedded::Ready {
                event: summary.clone(),
            },
            Some(Shown::Gone) => Embedded::Unavailable,
            Some(Shown::Loading) | None => Embedded::Loading,
        }
    }

    /// Asks for the events of `room_id` that replies `interest` shows answer,
    /// the last given first.
    pub(super) fn want(
        &self,
        interest: &mut Interest,
        client: &Client,
        me: &UserId,
        room_id: &RoomId,
        event_ids: impl IntoIterator<Item = OwnedEventId>,
    ) {
        let mut state = self.inner.state.lock().unwrap();
        let gap = client.get_room(room_id).map(|room| room.members_gap_at());
        let mut asked = false;
        for event_id in event_ids {
            let target = (room_id.to_owned(), event_id);
            if !interest.targets.insert(target.clone()) {
                continue;
            }
            state.clock += 1;
            let clock = state.clock;
            let entry = state
                .entries
                .entry(target.clone())
                .or_insert_with(|| Entry::new(clock));
            entry.used = clock;
            entry.waiters += 1;
            let first = entry.waiters == 1;
            let heard_all = entry.settled.is_some() && entry.settled == gap;
            let recheck = first
                && entry
                    .resolved_at
                    .is_none_or(|at| !heard_all && at.elapsed() >= RECHECK_AFTER);
            if recheck {
                entry.sealed = None;
            }
            match &entry.shown {
                Shown::Loading => state.push_front(&target),
                // Keys may have arrived since it was fetched.
                Shown::Ready(_) if entry.sealed.is_some() => state.push_front(&target),
                // Kept while nobody showed it: what was missed meanwhile, and
                // whether one the homeserver did not give is there now.
                Shown::Ready(_) | Shown::Gone if recheck => state.push_back(&target),
                _ => {}
            }
            asked = true;
        }
        if asked {
            if !state.started {
                state.started = true;
                let inner = Arc::downgrade(&self.inner);
                let wake = self.inner.wake.clone();
                let stop = self.inner.stop.clone();
                let client = client.clone();
                let me = me.to_owned();
                matrix_sdk::executor::spawn(work(inner, wake, stop, client, me));
            }
            drop(state);
            self.inner.wake.notify_one();
        }
    }
}

/// What a fetch came to.
pub(super) enum Outcome {
    Ready {
        summary: Box<EventSummary>,
        /// The edit it reads after.
        edit: Option<OwnedEventId>,
        /// The event, while it or an edit of it cannot be decrypted.
        sealed: Option<Box<Sealed>>,
        /// See `Entry::settled`.
        settled: Option<u64>,
    },
    /// The homeserver does not have it or will not give it.
    Gone,
    /// To be tried again, after the homeserver's delay when it named one.
    Retry {
        after: Option<Duration>,
        local: bool,
    },
}

/// A room event the worker hears of.
enum Heard {
    Redacted {
        room_id: OwnedRoomId,
        event_id: OwnedEventId,
        reason: Option<String>,
    },
    Edited {
        room_id: OwnedRoomId,
        event_id: OwnedEventId,
    },
    /// The account left the room, or joined it again.
    Membership { room_id: OwnedRoomId, joined: bool },
}

type Fetch =
    matrix_sdk::BoxFuture<'static, (Target, Result<Outcome, futures_util::future::Aborted>)>;

/// The account's worker: starts the fetches, applies their outcomes, and
/// what the account hears of the events resolved.
async fn work(
    inner: Weak<Inner>,
    wake: Arc<Notify>,
    mut stop: watch::Receiver<()>,
    client: Client,
    me: OwnedUserId,
) {
    let (heard_tx, mut heard) = mpsc::unbounded_channel();
    let handlers = listen(&client, heard_tx);
    let keys = client.encryption().room_keys_received_stream().await;
    let mut keys = std::pin::pin!(futures_util::stream::iter(keys).flatten());
    let mut running: FuturesUnordered<Fetch> = FuturesUnordered::new();
    let mut ignored = client.subscribe_to_ignore_user_list_changes();
    loop {
        let next = {
            let Some(inner) = inner.upgrade() else {
                break;
            };
            match start(&inner, &client, &me, &mut running) {
                Some(next) => next,
                // Nothing kept, nothing running: the worker and its hold on
                // the client end, as when the account signed out, and the
                // next event asked for starts another.
                None => break,
            }
        };
        let pause = next.map(|at| at.saturating_duration_since(Instant::now()));
        tokio::select! {
            _ = stop.changed() => break,
            () = wake.notified() => {}
            () = async {
                match pause {
                    Some(pause) => sleep(pause).await,
                    None => std::future::pending().await,
                }
            } => {}
            Some((target, outcome)) = running.next() => {
                let Ok(outcome) = outcome else { continue };
                let Some(inner) = inner.upgrade() else { break };
                finish(&inner, &client, target, outcome).await;
            }
            Some(received) = keys.next() => {
                let Some(inner) = inner.upgrade() else { break };
                let sessions = received.ok().map(|keys| {
                    let mut sessions: Sessions = HashMap::new();
                    for key in keys {
                        sessions.entry(key.room_id).or_default().insert(key.session_id);
                    }
                    sessions
                });
                // Without them some were missed: any may be among them.
                keys_arrived(&inner, sessions);
            }
            Some(event) = heard.recv() => {
                let Some(inner) = inner.upgrade() else { break };
                hear(&inner, event);
            }
            Some(_) = ignored.next() => {
                let Some(inner) = inner.upgrade() else { break };
                ignore_list_changed(&inner);
            }
        }
    }
    for handle in handlers {
        client.remove_event_handler(handle);
    }
    // The fetches running end with the worker.
    drop(running);
}

/// Listens to the redactions and edits of the account's rooms.
fn listen(client: &Client, heard: mpsc::UnboundedSender<Heard>) -> Vec<EventHandlerHandle> {
    let redactions = heard.clone();
    let heard_membership = heard.clone();
    let redaction = client.add_event_handler(move |event: SyncRoomRedactionEvent, room: Room| {
        let heard = redactions.clone();
        async move {
            let rules = room.clone_info().room_version_rules_or_default().redaction;
            if let Some(event_id) = event.redacts(&rules) {
                let reason = event.as_original().and_then(|e| e.content.reason.clone());
                let _ = heard.send(Heard::Redacted {
                    room_id: room.room_id().to_owned(),
                    event_id: event_id.to_owned(),
                    reason,
                });
            }
        }
    });
    let heard_sealed = heard.clone();
    let sealed_edit = client.add_event_handler(move |event: SyncRoomEncryptedEvent, room: Room| {
        let heard = heard_sealed.clone();
        async move {
            if let SyncRoomEncryptedEvent::Original(event) = event
                && let Some(EncryptedRelation::Replacement(replacement)) = &event.content.relates_to
            {
                let _ = heard.send(Heard::Edited {
                    room_id: room.room_id().to_owned(),
                    event_id: replacement.event_id.clone(),
                });
            }
        }
    });
    let edit = client.add_event_handler(move |event: SyncRoomMessageEvent, room: Room| {
        let heard = heard.clone();
        async move {
            if let SyncRoomMessageEvent::Original(event) = event
                && let Some(Relation::Replacement(replacement)) = &event.content.relates_to
            {
                let _ = heard.send(Heard::Edited {
                    room_id: room.room_id().to_owned(),
                    event_id: replacement.event_id.clone(),
                });
            }
        }
    });
    let me = client.user_id().map(ToOwned::to_owned);
    let memberships = heard_membership;
    let membership = client.add_event_handler(move |event: SyncRoomMemberEvent, room: Room| {
        let heard = memberships.clone();
        let me = me.clone();
        async move {
            if Some(event.state_key()) == me.as_ref() {
                let joined = *event.membership() == MembershipState::Join;
                let _ = heard.send(Heard::Membership {
                    room_id: room.room_id().to_owned(),
                    joined,
                });
            }
        }
    });
    vec![redaction, edit, sealed_edit, membership]
}

/// Starts the fetches there is room for. Returns when the next waiting one
/// may start, if one waits; `None` when the worker is no longer needed.
fn start(
    inner: &Inner,
    client: &Client,
    me: &UserId,
    running: &mut FuturesUnordered<Fetch>,
) -> Option<Option<Instant>> {
    let mut state = inner.state.lock().unwrap();
    if running.is_empty() && state.entries.is_empty() {
        state.started = false;
        state.queue.clear();
        return None;
    }
    let now = Instant::now();
    if let Some(until) = state.paused_until {
        if until > now {
            return Some(Some(until));
        }
        state.paused_until = None;
    }
    let mut later: Vec<Target> = Vec::new();
    let mut next: Option<Instant> = None;
    while running.len() < AT_ONCE {
        let Some(target) = state.queue.pop_front() else {
            break;
        };
        let keys = state.keys.get(&target.0).copied().unwrap_or_default();
        let Some(entry) = state.entries.get_mut(&target) else {
            continue;
        };
        entry.queued = false;
        if entry.waiters == 0 || entry.running.is_some() {
            continue;
        }
        if let Some(at) = entry.not_before
            && at > now
        {
            next = Some(next.map_or(at, |next| next.min(at)));
            later.push(target);
            continue;
        }
        // Only in a room the account is in.
        let Some(room) = client
            .get_room(&target.0)
            .filter(|room| room.state() == RoomState::Joined)
        else {
            continue;
        };
        let sealed = entry.sealed.clone().map(|sealed| (sealed, entry.settled));
        let (abort, registration) = AbortHandle::new_pair();
        entry.running = Some(Running {
            abort,
            keys,
            sessions: HashSet::new(),
            outdated: false,
        });
        let me = me.to_owned();
        let event_id = target.1.clone();
        let search = inner.search.lock().unwrap().upgrade();
        running.push(Box::pin(in_own_task(async move {
            let outcome = Abortable::new(
                async move { resolve(&room, &me, &event_id, sealed, search).await },
                registration,
            )
            .await;
            (target, outcome)
        })));
    }
    for target in later.into_iter().rev() {
        if let Some(entry) = state.entries.get_mut(&target) {
            entry.queued = true;
        }
        state.queue.push_front(target);
    }
    Some(next)
}

/// Applies what a fetch came to.
async fn finish(inner: &Inner, client: &Client, target: Target, outcome: Outcome) {
    // A key that arrived during the fetch may decrypt what it brought: read
    // again as ordinary, cancelable work (below), not here.
    let keys_moved = keys_since(inner, &target);
    let left = client
        .get_room(&target.0)
        .is_some_and(|room| room.state() != RoomState::Joined);
    let mut state = inner.state.lock().unwrap();
    let now = Instant::now();
    let mut paused = None;
    let Some(entry) = state.entries.get_mut(&target) else {
        return;
    };
    let Some(running) = entry.running.take() else {
        return;
    };
    // Left meanwhile: nothing it brought is shown (see `Heard::Membership`).
    if left {
        return;
    }
    let before = entry.shown.clone();
    let mut again = running.outdated;
    match outcome {
        Outcome::Ready { .. } if running.outdated => {}
        Outcome::Ready {
            mut summary,
            edit,
            sealed,
            settled,
        } => {
            entry.edit = edit;
            entry.settled = settled;
            if let Some(reason) = &entry.redacted {
                summary.body = EventBody::Redacted {
                    reason: reason.clone(),
                };
            }
            entry.shown = Shown::Ready(summary);
            let opens = |sealed: &Sealed| sealed.opens_with(Some(&running.sessions));
            if keys_moved && sealed.as_deref().is_some_and(opens) && entry.redacted.is_none() {
                again = true;
            }
            entry.sealed = sealed.filter(|_| entry.redacted.is_none());
            entry.failures = 0;
            entry.not_before = None;
            entry.resolved_at = Some(now);
        }
        Outcome::Gone => {
            // The homeserver's answer: a copy shown before is withdrawn, as
            // for a user the account ignores now, whose events it no longer
            // gives; one shown deleted stays so (some homeservers give a
            // deleted event no more), it has nothing left to show.
            let deleted = entry.redacted.is_some()
                || matches!(&entry.shown, Shown::Ready(summary) if matches!(summary.body, EventBody::Redacted { .. }));
            if !deleted {
                entry.shown = Shown::Gone;
            }
            entry.sealed = None;
            entry.settled = None;
            entry.resolved_at = Some(now);
        }
        Outcome::Retry { after, local } => {
            entry.failures += 1;
            if local && entry.failures >= LOCAL_ATTEMPTS {
                if !matches!(entry.shown, Shown::Ready(_)) {
                    entry.shown = Shown::Gone;
                }
            } else {
                let pause = after.unwrap_or_else(|| {
                    FIRST_PAUSE
                        .saturating_mul(1 << entry.failures.saturating_sub(1).min(6))
                        .min(LONGEST_PAUSE)
                });
                entry.not_before = Some(now + pause);
                again = true;
                paused = after.map(|after| now + after);
            }
        }
    }
    let changed = entry.shown != before;
    let wanted = entry.waiters > 0;
    if let Some(until) = paused {
        state.paused_until = Some(state.paused_until.map_or(until, |at| at.max(until)));
    }
    if again && wanted {
        state.push_front(&target);
    }
    if !wanted {
        state.trim();
    }
    drop(state);
    if changed {
        let _ = inner.changed.send(target);
    }
}

/// The users the account ignores changed, and with them what the homeserver
/// gives: none of an ignored user's events, all of them again once no longer
/// ignored. Every event resolved is read again: now when a timeline shows a
/// reply to it, else when one does again.
fn ignore_list_changed(inner: &Inner) {
    let mut state = inner.state.lock().unwrap();
    let shown: Vec<Target> = state
        .entries
        .iter_mut()
        .filter(|(_, entry)| entry.shown != Shown::Loading)
        .filter_map(|(target, entry)| {
            entry.resolved_at = None;
            entry.not_before = None;
            (entry.waiters > 0).then(|| target.clone())
        })
        .collect();
    for target in &shown {
        state.push_back(target);
    }
    drop(state);
    if !shown.is_empty() {
        inner.wake.notify_one();
    }
}

/// Whether keys arrived for the room of `target` since its fetch started.
fn keys_since(inner: &Inner, target: &Target) -> bool {
    let state = inner.state.lock().unwrap();
    let now = state.keys.get(&target.0).copied().unwrap_or_default();
    state
        .entries
        .get(target)
        .and_then(|entry| entry.running.as_ref())
        .is_some_and(|running| running.keys != now)
}

/// The sessions keys arrived for, by room.
type Sessions = HashMap<OwnedRoomId, HashSet<String>>;

/// Keys arrived for `sessions` (any of all rooms when some were missed): the
/// events shown that could not be decrypted, or an edit of which could not
/// be, are read again.
fn keys_arrived(inner: &Inner, sessions: Option<Sessions>) {
    let mut state = inner.state.lock().unwrap();
    let rooms: HashSet<OwnedRoomId> = match &sessions {
        Some(sessions) => sessions.keys().cloned().collect(),
        None => state.entries.keys().map(|(room, _)| room.clone()).collect(),
    };
    for room in &rooms {
        *state.keys.entry(room.clone()).or_default() += 1;
    }
    let mut sealed: Vec<Target> = Vec::new();
    for (target, entry) in &mut state.entries {
        if !rooms.contains(&target.0) {
            continue;
        }
        let arrived = sessions.as_ref().map(|sessions| &sessions[&target.0]);
        match (&mut entry.running, arrived) {
            (Some(running), Some(arrived)) => running.sessions.extend(arrived.iter().cloned()),
            (Some(running), None) => running.outdated = true,
            (None, _) => {}
        }
        let opens = |sealed: &Sealed| sealed.opens_with(arrived);
        if entry.waiters > 0 && entry.sealed.as_deref().is_some_and(opens) {
            sealed.push(target.clone());
        }
    }
    for target in &sealed {
        state.push_front(target);
    }
    drop(state);
    if !sealed.is_empty() {
        inner.wake.notify_one();
    }
}

/// A redaction or an edit of an event: what is shown of it follows.
fn hear(inner: &Inner, heard: Heard) {
    let mut state = inner.state.lock().unwrap();
    match heard {
        Heard::Redacted {
            room_id,
            event_id,
            reason,
        } => {
            // The edit a quote reads after, deleted: the quote is read again.
            let edited: Vec<Target> = state
                .entries
                .iter()
                .filter(|((room, _), entry)| {
                    let held = |sealed: &Sealed| sealed.has_edit(&event_id);
                    *room == room_id
                        && (entry.edit.as_deref() == Some(&*event_id)
                            || entry.sealed.as_deref().is_some_and(held))
                })
                .map(|(target, _)| target.clone())
                .collect();
            for target in edited {
                let entry = state.entries.get_mut(&target).expect("listed above");
                entry.edit = None;
                entry.sealed = None;
                let requeue = match &mut entry.running {
                    Some(running) => {
                        running.outdated = true;
                        false
                    }
                    None if entry.waiters > 0 => true,
                    None => {
                        entry.resolved_at = None;
                        false
                    }
                };
                if requeue {
                    state.push_front(&target);
                }
                inner.wake.notify_one();
            }
            let target = (room_id, event_id);
            let Some(entry) = state.entries.get_mut(&target) else {
                return;
            };
            entry.redacted = Some(reason.clone());
            entry.sealed = None;
            let changed = match &mut entry.shown {
                Shown::Ready(summary) => {
                    summary.body = EventBody::Redacted { reason };
                    true
                }
                _ => false,
            };
            drop(state);
            if changed {
                let _ = inner.changed.send(target);
            }
        }
        Heard::Membership { room_id, joined } => {
            // Sync repeats the account's own membership with the room's
            // state: only a change counts.
            let changed = if joined {
                state.left.remove(&room_id)
            } else {
                state.left.insert(room_id.clone())
            };
            if !changed {
                return;
            }
            let targets: Vec<Target> = state
                .entries
                .keys()
                .filter(|(room, _)| *room == room_id)
                .cloned()
                .collect();
            let mut withdrawn = Vec::new();
            for target in targets {
                if joined {
                    if state.entries[&target].waiters > 0 {
                        state.push_front(&target);
                    }
                    continue;
                }
                // Left: what was fetched of its messages is not shown, and no
                // fetch of them goes on.
                let entry = state.entries.get_mut(&target).expect("listed above");
                if let Some(running) = entry.running.take() {
                    running.abort.abort();
                }
                entry.sealed = None;
                entry.edit = None;
                entry.resolved_at = None;
                if entry.shown != Shown::Loading {
                    entry.shown = Shown::Loading;
                    withdrawn.push(target);
                }
            }
            drop(state);
            if joined {
                inner.wake.notify_one();
            }
            for target in withdrawn {
                let _ = inner.changed.send(target);
            }
        }
        Heard::Edited { room_id, event_id } => {
            let target = (room_id, event_id);
            let Some(entry) = state.entries.get_mut(&target) else {
                return;
            };
            if entry.redacted.is_some() {
                return;
            }
            // What is kept of it lacks this edit.
            entry.sealed = None;
            match &mut entry.running {
                Some(running) => running.outdated = true,
                None if entry.waiters > 0 => {
                    state.push_front(&target);
                    drop(state);
                    inner.wake.notify_one();
                }
                // Read again when it is shown again.
                None => entry.resolved_at = None,
            }
        }
    }
}

/// Resolves one event: decrypts `sealed` again when there is one, which is as
/// settled as it was, else loads it.
async fn resolve(
    room: &Room,
    me: &UserId,
    event_id: &EventId,
    sealed: Option<(Box<Sealed>, Option<u64>)>,
    search: Option<Arc<super::search::SearchIndex>>,
) -> Outcome {
    // From the room's cache first. What this device knows deleted is applied
    // to what the cache holds; when the search index cannot say now, the
    // event is read from the homeserver instead, which knows.
    let mut sealed = sealed;
    let mut fresh = false;
    let (event, raw, copies, deleted, sessions, settled) = loop {
        let gap = room.members_gap_at();
        let (event, mut copies, cached, mut settled) =
            match sealed.take() {
                Some((sealed, settled)) => (sealed.event, sealed.edits, true, settled),
                None => match load_from(room, event_id, fresh, Some(single_attempt())).await {
                    Ok((event, edits, cached)) => {
                        let mut copies: Vec<Value> =
                            edits.iter().filter_map(|e| raw_value(e.raw())).collect();
                        copies.extend(raw_value(event.raw()).and_then(|raw| {
                            raw.pointer("/unsigned/m.relations/m.replace").cloned()
                        }));
                        (event, copies, cached, (!cached).then_some(gap))
                    }
                    Err(error) => return failure(&error),
                },
            };
        // An event the cache or the homeserver gave undecrypted is decrypted
        // with the keys there are now.
        let event = if event.kind.is_utd() {
            match room
                .decrypt_event(
                    event
                        .raw()
                        .cast_ref_unchecked::<OriginalSyncRoomEncryptedEvent>(),
                    None,
                )
                .await
            {
                Ok(decrypted) => decrypted,
                Err(_) => event,
            }
        } else {
            event
        };
        let Some(raw) = raw_value(event.raw()) else {
            return Outcome::Gone;
        };
        let mut sessions = HashSet::new();
        if !super::mentions::redacted(&raw) {
            sessions = decrypt_edits(room, &mut copies).await;
            // A homeserver that bundles no edit with the event (Tuwunel) is
            // asked for its newest edits, as any is when the one it bundled
            // cannot be read.
            if !cached
                && copies.iter().all(|edit| edit["type"] == ENCRYPTED)
                && (!copies.is_empty() || !bundles_edits(room).await)
            {
                let edits = newest_edits(room, event_id).await;
                settled = settled.filter(|_| edits.is_some());
                copies.extend(edits.unwrap_or_default());
                sessions = decrypt_edits(room, &mut copies).await;
            }
        }
        let Some(search) = &search else {
            break (event, raw, copies, false, sessions, settled);
        };
        // The event deleted, or without an edit deleted since.
        let mut ids: Vec<String> = copies
            .iter()
            .filter_map(|copy| copy["event_id"].as_str().map(str::to_owned))
            .collect();
        ids.extend(raw["event_id"].as_str().map(str::to_owned));
        let Some(known) = super::search::known_redacted(search, room, ids).await else {
            if fresh {
                // The homeserver's own copy: it knows.
                break (event, raw, copies, false, sessions, settled);
            }
            fresh = true;
            continue;
        };
        copies.retain(|copy| {
            copy["event_id"]
                .as_str()
                .is_none_or(|id| !known.contains(id))
        });
        let deleted = !super::mentions::redacted(&raw)
            && raw["event_id"]
                .as_str()
                .is_some_and(|id| known.contains(id));
        let raw = match raw
            .pointer("/unsigned/m.relations/m.replace/event_id")
            .and_then(Value::as_str)
        {
            Some(edit) if known.contains(edit) => {
                let mut raw = raw.clone();
                if let Some(relations) = raw
                    .pointer_mut("/unsigned/m.relations")
                    .and_then(Value::as_object_mut)
                {
                    relations.remove("m.replace");
                }
                raw
            }
            _ => raw,
        };
        let event =
            super::timeline::known_copy(&raw_value(event.raw()).unwrap_or_default(), raw.clone())
                .unwrap_or(event);
        break (event, raw, copies, deleted, sessions, settled);
    };
    let (edit, shown) = match super::mentions::latest_edit(&raw, &copies) {
        Some((edit, content)) if !deleted => (EventId::parse(edit).ok(), Some(content)),
        _ => (None, None),
    };
    let sealed = (!deleted && (event.kind.is_utd() || !sessions.is_empty())).then(|| {
        Box::new(Sealed {
            event: event.clone(),
            edits: copies,
            sessions,
        })
    });
    match super::timeline::summary_of(room, me, event, shown).await {
        Some(mut summary) => {
            if deleted {
                summary.body = EventBody::Redacted { reason: None };
            }
            Outcome::Ready {
                summary: Box::new(summary),
                edit,
                sealed,
                settled,
            }
        }
        None => Outcome::Gone,
    }
}

/// Decrypts the edits that are encrypted, with the keys there are now. Gives
/// the sessions of those that cannot be.
async fn decrypt_edits(room: &Room, edits: &mut [Value]) -> HashSet<String> {
    let mut unread = HashSet::new();
    for edit in edits.iter_mut().filter(|edit| edit["type"] == ENCRYPTED) {
        if let Some(readable) = super::mentions::readable_edit(room, edit).await {
            *edit = readable;
        } else {
            unread.extend(edit["content"]["session_id"].as_str().map(str::to_owned));
        }
    }
    unread
}

/// Whether the homeserver gives an event's latest edit with the event, so
/// that one without an edit has none: Synapse, known by a flag only it sets
/// among what it supports, as this device last read it. Tuwunel does not.
pub(super) async fn bundles_edits(room: &Room) -> bool {
    room.client()
        .supported_versions_cached()
        .await
        .ok()
        .flatten()
        .is_some_and(|supported| {
            supported
                .features
                .contains(&FeatureFlag::from("org.matrix.label_based_filtering"))
        })
}

/// The newest edits the homeserver has of `event_id`, as raw events; `None`
/// when it cannot say now.
pub(super) async fn newest_edits(room: &Room, event_id: &EventId) -> Option<Vec<Value>> {
    let options = matrix_sdk::room::RelationsOptions {
        dir: matrix_sdk::ruma::api::Direction::Backward,
        limit: Some(matrix_sdk::ruma::UInt::from(10u32)),
        include_relations: matrix_sdk::room::IncludeRelations::RelationsOfType(
            RelationType::Replacement,
        ),
        ..Default::default()
    };
    let page = room.relations(event_id.to_owned(), options).await.ok()?;
    Some(
        page.chunk
            .iter()
            .filter_map(|edit| raw_value(edit.raw()))
            .collect(),
    )
}

/// One request, without retries of the HTTP client's own: the worker
/// decides.
fn single_attempt() -> RequestConfig {
    RequestConfig::default().disable_retry()
}

/// A room's event with the edits this device has of it: from the room's
/// event cache unless `fresh`, else from the homeserver: the event, or its
/// context when the homeserver refuses the event alone.
pub(super) async fn load(
    room: &Room,
    event_id: &EventId,
    fresh: bool,
    config: Option<RequestConfig>,
) -> matrix_sdk::Result<(TimelineEvent, Vec<TimelineEvent>)> {
    load_from(room, event_id, fresh, config)
        .await
        .map(|(event, edits, _)| (event, edits))
}

/// [`load`], and whether the event came from the room's cache.
async fn load_from(
    room: &Room,
    event_id: &EventId,
    fresh: bool,
    config: Option<RequestConfig>,
) -> matrix_sdk::Result<(TimelineEvent, Vec<TimelineEvent>, bool)> {
    if !fresh
        && let Some((cache, _handles)) = crate::util::room_event_cache(room).await
        && let Ok(Some(found)) = cache
            .find_event_with_relations(event_id, Some(vec![RelationType::Replacement]))
            .await
    {
        return Ok((found.0, found.1, true));
    }
    match room.event(event_id, config).await {
        Ok(event) => Ok((event, Vec::new(), false)),
        // Without the members of a large room: one event is wanted.
        Err(error) if refused(&error) && room.state() == RoomState::Joined => match room
            .event_with_context(event_id, true, uint!(0), config)
            .await
        {
            Ok(context) => context
                .event
                .map(|event| (event, Vec::new(), false))
                .ok_or(error),
            Err(context_error) => Err(context_error),
        },
        Err(error) => Err(error),
    }
}

/// Whether the homeserver refused the event: unknown or not to be seen.
pub(super) fn refused(error: &matrix_sdk::Error) -> bool {
    crate::error::refused_with(error.as_client_api_error(), &[403, 404])
}

/// What a failed load comes to.
pub(super) fn failure(error: &matrix_sdk::Error) -> Outcome {
    if let matrix_sdk::Error::UnknownError(error) = error
        && error.is::<MismatchedEventError>()
    {
        return Outcome::Gone;
    }
    if let Some(api) = error.as_client_api_error() {
        return match api.status_code.as_u16() {
            429 => Outcome::Retry {
                after: retry_after(api),
                local: false,
            },
            408 | 500..=599 => Outcome::Retry {
                after: None,
                local: false,
            },
            _ if !crate::error::by_homeserver(api) => Outcome::Retry {
                after: None,
                local: false,
            },
            _ => Outcome::Gone,
        };
    }
    match error {
        // No answer: the connection, a timeout.
        matrix_sdk::Error::Http(_) => Outcome::Retry {
            after: None,
            local: false,
        },
        _ => Outcome::Retry {
            after: None,
            local: true,
        },
    }
}

/// The delay a rate limit asks for, up to `LONGEST_ASKED`.
fn retry_after(api: &matrix_sdk::ruma::api::error::Error) -> Option<Duration> {
    let asked = match api.error_kind()? {
        ErrorKind::LimitExceeded(limit) => match limit.retry_after.as_ref()? {
            RetryAfter::Delay(delay) => *delay,
            RetryAfter::DateTime(when) => when
                .duration_since(matrix_sdk::ruma::time::SystemTime::now())
                .unwrap_or_default(),
        },
        _ => return None,
    };
    Some(asked.min(LONGEST_ASKED))
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    pub(in crate::account) fn http_error(
        status: u16,
        body: serde_json::Value,
    ) -> matrix_sdk::Error {
        answered_with(status, &body.to_string())
    }

    /// What the SDK says of a request answered with `status` and `body`.
    fn answered_with(status: u16, body: &str) -> matrix_sdk::Error {
        use matrix_sdk::ruma::api::{EndpointError as _, error::FromHttpResponseError};
        let response = matrix_sdk::ruma::exports::http::Response::builder()
            .status(status)
            .body(body.as_bytes())
            .unwrap();
        matrix_sdk::Error::Http(Box::new(matrix_sdk::HttpError::Api(Box::new(
            FromHttpResponseError::Server(matrix_sdk::RumaApiError::from_http_response(response)),
        ))))
    }

    fn error(status: u16, errcode: &str) -> matrix_sdk::Error {
        http_error(
            status,
            serde_json::json!({ "errcode": errcode, "error": "x" }),
        )
    }

    use matrix_sdk::{
        ruma::{
            api::client::sync::sync_events::msc4186 as sync, event_id, owned_room_id, serde::Raw,
            user_id,
        },
        test_utils::{
            mocks::MatrixMockServer,
            wiremock::{
                Mock, Request, ResponseTemplate,
                matchers::{method, path_regex},
            },
        },
    };

    fn summary(text: &str) -> Box<EventSummary> {
        Box::new(EventSummary {
            event_id: Some("$question".to_owned()),
            sender: "@friend:example.org".to_owned(),
            sender_profile: None,
            ts: 1,
            body: EventBody::Message {
                event_type: "m.room.message".to_owned(),
                content: serde_json::json!({ "msgtype": "m.text", "body": text }),
            },
            local: false,
            failed: false,
        })
    }

    fn target() -> Target {
        (
            owned_room_id!("!room:example.org"),
            event_id!("$question").to_owned(),
        )
    }

    async fn offline_client() -> Client {
        Client::builder()
            .homeserver_url("http://127.0.0.1:9")
            .build()
            .await
            .unwrap()
    }

    /// The account's replies with one event being fetched for one timeline,
    /// its worker not started.
    fn running() -> (Replies, Interest, AbortHandle) {
        let replies = Replies::default();
        let mut interest = replies.interest();
        interest.targets.insert(target());
        let (abort, _registration) = AbortHandle::new_pair();
        let mut state = replies.inner.state.lock().unwrap();
        state.started = true;
        let mut entry = Entry::new(1);
        entry.waiters = 1;
        entry.running = Some(Running {
            abort: abort.clone(),
            keys: 0,
            sessions: HashSet::new(),
            outdated: false,
        });
        state.entries.insert(target(), entry);
        drop(state);
        (replies, interest, abort)
    }

    fn shown(replies: &Replies) -> Embedded {
        let (room, event) = target();
        replies.shown(&room, &event)
    }

    #[tokio::test]
    async fn a_redaction_heard_during_a_fetch_shows_the_event_deleted() {
        let (replies, _interest, _) = running();
        let (room_id, event_id) = target();
        hear(
            &replies.inner,
            Heard::Redacted {
                room_id,
                event_id,
                reason: Some("spam".to_owned()),
            },
        );
        // The answer still has the words.
        finish(
            &replies.inner,
            &offline_client().await,
            target(),
            Outcome::Ready {
                summary: summary("the words"),
                edit: None,
                sealed: None,
                settled: None,
            },
        )
        .await;
        let Embedded::Ready { event } = shown(&replies) else {
            panic!("the event is shown");
        };
        assert_eq!(
            event.body,
            EventBody::Redacted {
                reason: Some("spam".to_owned())
            }
        );
    }

    #[test]
    fn a_quote_shows_nothing_of_an_ignored_user() {
        let quote = Embedded::Ready {
            event: summary("the words"),
        };
        let friend = user_id!("@friend:example.org").to_owned();
        let other = user_id!("@other:example.org").to_owned();
        assert_eq!(
            unless_ignored(quote.clone(), &[other.clone(), friend]),
            Embedded::Unavailable
        );
        assert_eq!(unless_ignored(quote.clone(), &[other]), quote);
        assert_eq!(unless_ignored(Embedded::Loading, &[]), Embedded::Loading);
    }

    #[tokio::test]
    async fn a_refusal_withdraws_a_copy_shown_before() {
        let (replies, _interest, abort) = running();
        let client = offline_client().await;
        finish(
            &replies.inner,
            &client,
            target(),
            Outcome::Ready {
                summary: summary("the words"),
                edit: None,
                sealed: None,
                settled: None,
            },
        )
        .await;
        // Read again (its sender ignored now), and refused.
        replies
            .inner
            .state
            .lock()
            .unwrap()
            .entries
            .get_mut(&target())
            .unwrap()
            .running = Some(Running {
            abort,
            keys: 0,
            sessions: HashSet::new(),
            outdated: false,
        });
        finish(&replies.inner, &client, target(), Outcome::Gone).await;
        assert_eq!(shown(&replies), Embedded::Unavailable);
    }

    #[tokio::test]
    async fn a_refusal_keeps_a_quote_shown_deleted() {
        let (replies, _interest, abort) = running();
        let client = offline_client().await;
        let mut deleted = summary("the words");
        deleted.body = EventBody::Redacted { reason: None };
        finish(
            &replies.inner,
            &client,
            target(),
            Outcome::Ready {
                summary: deleted,
                edit: None,
                sealed: None,
                settled: None,
            },
        )
        .await;
        replies
            .inner
            .state
            .lock()
            .unwrap()
            .entries
            .get_mut(&target())
            .unwrap()
            .running = Some(Running {
            abort,
            keys: 0,
            sessions: HashSet::new(),
            outdated: false,
        });
        // Read again, and the homeserver no longer gives a deleted message.
        finish(&replies.inner, &client, target(), Outcome::Gone).await;
        let Embedded::Ready { event } = shown(&replies) else {
            panic!("the quote is shown deleted");
        };
        assert_eq!(event.body, EventBody::Redacted { reason: None });
    }

    #[tokio::test]
    async fn a_change_of_the_ignored_users_reads_every_event_again() {
        let (replies, _interest, _) = running();
        finish(
            &replies.inner,
            &offline_client().await,
            target(),
            Outcome::Gone,
        )
        .await;
        let kept = (
            owned_room_id!("!room:example.org"),
            event_id!("$kept").to_owned(),
        );
        {
            let mut state = replies.inner.state.lock().unwrap();
            let mut entry = Entry::new(2);
            entry.shown = Shown::Gone;
            entry.resolved_at = Some(Instant::now());
            state.entries.insert(kept.clone(), entry);
        }
        ignore_list_changed(&replies.inner);
        let state = replies.inner.state.lock().unwrap();
        // The one shown is fetched again now, the one kept when shown again.
        assert_eq!(state.queue, VecDeque::from([target()]));
        assert!(state.entries[&kept].resolved_at.is_none());
        assert!(!state.entries[&kept].queued);
    }

    #[tokio::test]
    async fn a_redaction_heard_after_shows_the_shown_event_deleted() {
        let (replies, _interest, _) = running();
        finish(
            &replies.inner,
            &offline_client().await,
            target(),
            Outcome::Ready {
                summary: summary("the words"),
                edit: None,
                sealed: None,
                settled: None,
            },
        )
        .await;
        let mut changed = replies.subscribe();
        let (room_id, event_id) = target();
        hear(
            &replies.inner,
            Heard::Redacted {
                room_id,
                event_id,
                reason: None,
            },
        );
        assert_eq!(changed.try_recv().unwrap(), target());
        let Embedded::Ready { event } = shown(&replies) else {
            panic!("the event is shown");
        };
        assert_eq!(event.body, EventBody::Redacted { reason: None });
    }

    #[tokio::test]
    async fn the_deletion_of_the_edit_a_quote_reads_after_reads_it_again() {
        let (replies, _interest, _) = running();
        finish(
            &replies.inner,
            &offline_client().await,
            target(),
            Outcome::Ready {
                summary: summary("the edited words"),
                edit: Some(event_id!("$edit").to_owned()),
                sealed: None,
                settled: None,
            },
        )
        .await;
        assert!(replies.inner.state.lock().unwrap().queue.is_empty());
        hear(
            &replies.inner,
            Heard::Redacted {
                room_id: target().0,
                event_id: event_id!("$edit").to_owned(),
                reason: None,
            },
        );
        let state = replies.inner.state.lock().unwrap();
        assert_eq!(state.queue.front(), Some(&target()));
        // The message itself is not deleted.
        assert!(state.entries[&target()].redacted.is_none());
    }

    #[tokio::test]
    async fn leaving_the_room_withdraws_its_quotes_and_ends_their_fetches() {
        let (replies, _interest, abort) = running();
        let membership = |joined| {
            hear(
                &replies.inner,
                Heard::Membership {
                    room_id: target().0,
                    joined,
                },
            )
        };
        // Sync repeating that the account is in the room changes nothing.
        membership(true);
        assert!(!abort.is_aborted());
        membership(false);
        assert!(abort.is_aborted());
        // Joined again, it is fetched again.
        membership(true);
        assert_eq!(
            replies.inner.state.lock().unwrap().queue.front(),
            Some(&target())
        );
        // A quote shown before is withdrawn when the room is left.
        {
            let mut state = replies.inner.state.lock().unwrap();
            let entry = state.entries.get_mut(&target()).unwrap();
            entry.shown = Shown::Ready(summary("the words"));
        }
        let mut changed = replies.subscribe();
        membership(false);
        assert_eq!(changed.try_recv().unwrap(), target());
        assert_eq!(shown(&replies), Embedded::Loading);
    }

    #[tokio::test]
    async fn an_edit_heard_during_a_fetch_fetches_it_again() {
        let (replies, _interest, _) = running();
        let (room_id, event_id) = target();
        hear(&replies.inner, Heard::Edited { room_id, event_id });
        finish(
            &replies.inner,
            &offline_client().await,
            target(),
            Outcome::Ready {
                summary: summary("before the edit"),
                edit: None,
                sealed: None,
                settled: None,
            },
        )
        .await;
        assert_eq!(shown(&replies), Embedded::Loading);
        assert_eq!(
            replies.inner.state.lock().unwrap().queue.front(),
            Some(&target())
        );
    }

    #[tokio::test]
    async fn a_rate_limit_pauses_every_fetch_without_holding_a_place() {
        let (replies, _interest, _) = running();
        let client = offline_client().await;
        let me = user_id!("@me:example.org");
        finish(
            &replies.inner,
            &client,
            target(),
            Outcome::Retry {
                after: Some(Duration::from_secs(7)),
                local: false,
            },
        )
        .await;
        // Still a placeholder, never a failure.
        assert_eq!(shown(&replies), Embedded::Loading);
        let mut started = FuturesUnordered::new();
        let next = start(&replies.inner, &client, me, &mut started);
        assert!(started.is_empty(), "nothing starts while paused");
        let wait = next
            .flatten()
            .unwrap()
            .saturating_duration_since(Instant::now());
        assert!(wait > Duration::from_secs(6), "it waits as asked: {wait:?}");
        let state = replies.inner.state.lock().unwrap();
        assert!(state.entries[&target()].running.is_none());
        assert_eq!(state.queue.front(), Some(&target()));
    }

    #[tokio::test]
    async fn keys_for_its_room_decrypt_an_event_shown_undecrypted_again() {
        let (replies, _interest, _) = running();
        let sealed = TimelineEvent::from_utd(
            matrix_sdk::ruma::serde::Raw::from_json_string(
                serde_json::json!({
                    "type": "m.room.encrypted",
                    "event_id": "$question",
                    "sender": "@friend:example.org",
                    "origin_server_ts": 1,
                    "content": {},
                })
                .to_string(),
            )
            .unwrap(),
            matrix_sdk::deserialized_responses::UnableToDecryptInfo {
                session_id: None,
                reason: matrix_sdk::deserialized_responses::UnableToDecryptReason::Unknown,
            },
        );
        finish(
            &replies.inner,
            &offline_client().await,
            target(),
            Outcome::Ready {
                summary: summary("sealed"),
                edit: None,
                sealed: Some(Box::new(Sealed {
                    event: sealed,
                    edits: Vec::new(),
                    sessions: HashSet::new(),
                })),
                settled: None,
            },
        )
        .await;
        assert!(replies.inner.state.lock().unwrap().queue.is_empty());
        // Keys of another room change nothing; of its room, it is read again.
        keys_arrived(
            &replies.inner,
            Some(HashMap::from([(
                owned_room_id!("!other:example.org"),
                HashSet::new(),
            )])),
        );
        assert!(replies.inner.state.lock().unwrap().queue.is_empty());
        keys_arrived(
            &replies.inner,
            Some(HashMap::from([(target().0, HashSet::new())])),
        );
        assert_eq!(
            replies.inner.state.lock().unwrap().queue.front(),
            Some(&target())
        );
    }

    #[tokio::test]
    async fn an_event_shown_undecrypted_is_decrypted_again_when_shown_again() {
        let (replies, interest, _) = running();
        let me = user_id!("@me:example.org");
        let client = offline_client().await;
        {
            let mut state = replies.inner.state.lock().unwrap();
            let entry = state.entries.get_mut(&target()).unwrap();
            entry.running = None;
            entry.shown = Shown::Ready(summary("sealed"));
            entry.sealed = Some(Box::new(Sealed {
                event: TimelineEvent::from_plaintext(
                    Raw::from_json_string("{}".to_owned()).unwrap(),
                ),
                edits: Vec::new(),
                sessions: HashSet::new(),
            }));
            entry.resolved_at = Some(Instant::now());
        }
        // The timeline closes, and opens again later.
        drop(interest);
        let mut again = replies.interest();
        replies.want(&mut again, &client, me, &target().0, [target().1]);
        assert_eq!(
            replies.inner.state.lock().unwrap().queue.front(),
            Some(&target())
        );
    }

    use matrix_sdk_base::crypto::{
        olm::ExportedRoomKey,
        vodozemac::{
            Curve25519PublicKey, Curve25519SecretKey,
            megolm::{GroupSession, InboundGroupSession, SessionConfig},
        },
    };

    /// A room of a homeserver with a message far up, answered by a reply:
    /// `synapse` gives an event's edit with the event.
    struct Quoted {
        server: MatrixMockServer,
        client: Client,
        replies: Replies,
    }

    impl Quoted {
        async fn new(synapse: bool) -> Self {
            let server = MatrixMockServer::new().await;
            let client = server.client_builder().no_server_versions().build().await;
            server
                .mock_versions()
                .with_feature("org.matrix.label_based_filtering", synapse)
                .ok()
                .mount()
                .await;
            client.supported_versions().await.unwrap();
            crate::account::fake::sync_joined_room(&server, &client, &*target().0).await;
            let quoted = Self {
                server,
                client,
                replies: Replies::default(),
            };
            quoted.message(None).await;
            Mock::given(method("GET"))
                .and(path_regex("/relations/"))
                .respond_with(
                    ResponseTemplate::new(200).set_body_json(serde_json::json!({ "chunk": [] })),
                )
                .mount(quoted.server.server())
                .await;
            quoted
        }

        /// What the homeserver gives from now on: the message, with an edit.
        async fn message(&self, edit: Option<Value>) {
            let mut event = serde_json::json!({
                "event_id": "$question", "type": "m.room.message",
                "room_id": target().0, "sender": "@friend:example.org",
                "origin_server_ts": 1,
                "content": { "msgtype": "m.text", "body": "the words" },
                "unsigned": {},
            });
            if let Some(edit) = edit {
                event["unsigned"]["m.relations"]["m.replace"] = edit;
            }
            Mock::given(method("GET"))
                .and(path_regex("/event/"))
                .respond_with(ResponseTemplate::new(200).set_body_json(event))
                .with_priority(1)
                .up_to_n_times(1)
                .mount(self.server.server())
                .await;
        }

        async fn sync(&self, limited: bool, events: &[Value]) {
            let mut response = sync::Response::new("next".to_owned());
            let mut room = sync::response::Room::new();
            room.limited = limited;
            room.timeline = events
                .iter()
                .map(|event| Raw::new(event).unwrap().cast_unchecked())
                .collect();
            response.rooms.insert(target().0, room);
            self.client
                .process_sliding_sync_test_helper(&response, &Default::default())
                .await
                .unwrap();
        }

        /// How often the homeserver was asked for the event and for edits.
        async fn asked(&self) -> (usize, usize) {
            let requests = self.server.server().received_requests().await.unwrap();
            let of = |part: &str| {
                let at = |request: &&Request| request.url.path().contains(part);
                requests.iter().filter(at).count()
            };
            (of("/event/"), of("/relations/"))
        }

        /// A timeline shows the reply, until what this gives is dropped.
        fn show(&self) -> Interest {
            let (room_id, event_id) = target();
            let mut interest = self.replies.interest();
            let me = user_id!("@me:example.org");
            self.replies
                .want(&mut interest, &self.client, me, &room_id, [event_id]);
            interest
        }

        /// Waits until nothing is fetched and `is` holds.
        async fn until(&self, is: impl Fn(&Entry) -> bool) {
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    {
                        let state = self.replies.inner.state.lock().unwrap();
                        let entry = &state.entries[&target()];
                        if !entry.queued && entry.running.is_none() && is(entry) {
                            break;
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .expect("it comes to that");
        }

        async fn import(&self, key: ExportedRoomKey) {
            let export =
                matrix_sdk_base::crypto::encrypt_room_key_export(&[key], "passphrase", 1).unwrap();
            let encryption = self.client.encryption();
            encryption
                .import_room_keys_from_string(export, "passphrase")
                .await
                .unwrap();
        }

        fn words(&self) -> String {
            let Embedded::Ready { event } = shown(&self.replies) else {
                panic!("the event is shown");
            };
            let EventBody::Message { content, .. } = event.body else {
                panic!("the event is a message");
            };
            content["body"].as_str().unwrap().to_owned()
        }

        /// Opens a timeline that shows the reply, minutes after the last one
        /// closed: gives what it shows once nothing is fetched any more, and
        /// how often the homeserver was asked for the event and for edits.
        async fn open(&self) -> (String, usize, usize) {
            let before = self.asked().await;
            for entry in self
                .replies
                .inner
                .state
                .lock()
                .unwrap()
                .entries
                .values_mut()
            {
                entry.resolved_at = entry.resolved_at.map(|at| at - Duration::from_secs(300));
            }
            let _shown = self.show();
            self.until(|entry| entry.shown != Shown::Loading).await;
            let after = self.asked().await;
            (self.words(), after.0 - before.0, after.1 - before.1)
        }
    }

    fn edit(id: &str, words: &str) -> Value {
        serde_json::json!({
            "event_id": id, "type": "m.room.message",
            "sender": "@friend:example.org", "origin_server_ts": 2,
            "content": {
                "msgtype": "m.text", "body": format!("* {words}"),
                "m.new_content": { "msgtype": "m.text", "body": words },
                "m.relates_to": { "rel_type": "m.replace", "event_id": "$question" },
            },
        })
    }

    fn words(text: &str, events: usize, edits: usize) -> (String, usize, usize) {
        (text.to_owned(), events, edits)
    }

    #[tokio::test]
    async fn a_quote_is_asked_for_again_only_after_something_was_missed() {
        let quoted = Quoted::new(true).await;
        assert_eq!(quoted.open().await, words("the words", 1, 0));
        // Opened again, and after other messages: nothing was missed.
        assert_eq!(quoted.open().await, words("the words", 0, 0));
        quoted
            .sync(
                false,
                &[edit("$other", "of another")].map(|mut other| {
                    other["content"]["m.relates_to"]["event_id"] = "$elsewhere".into();
                    other
                }),
            )
            .await;
        assert_eq!(quoted.open().await, words("the words", 0, 0));
        // An edit a sync brings while no timeline shows it.
        let first = edit("$first", "better words");
        quoted.message(Some(first.clone())).await;
        quoted.sync(false, &[first]).await;
        quoted.until(|entry| entry.resolved_at.is_none()).await;
        assert_eq!(quoted.open().await, words("better words", 1, 0));
        assert_eq!(quoted.open().await, words("better words", 0, 0));
        // An edit among the events a sync skipped.
        quoted.message(Some(edit("$second", "best words"))).await;
        quoted.sync(true, &[]).await;
        assert_eq!(quoted.open().await, words("best words", 1, 0));
        assert_eq!(quoted.open().await, words("best words", 0, 0));
    }

    #[tokio::test]
    async fn a_homeserver_that_gives_no_edit_with_an_event_is_asked_for_it_once() {
        let quoted = Quoted::new(false).await;
        assert_eq!(quoted.open().await, words("the words", 1, 1));
        assert_eq!(quoted.open().await, words("the words", 0, 0));
    }

    /// An edit as the homeserver has it in an encrypted room, and its key.
    fn sealed_edit(id: &str, words: &str) -> (Value, ExportedRoomKey) {
        let mut session = GroupSession::new(SessionConfig::version_1());
        let mut inbound =
            InboundGroupSession::new(&session.session_key(), SessionConfig::version_1());
        let sender_key = Curve25519PublicKey::from(&Curve25519SecretKey::new()).to_base64();
        let mut sealed = edit(id, words);
        let plain = serde_json::json!({
            "type": "m.room.message", "room_id": target().0, "content": sealed["content"],
        });
        sealed["type"] = ENCRYPTED.into();
        sealed["content"] = serde_json::json!({
            "algorithm": "m.megolm.v1.aes-sha2",
            "ciphertext": session.encrypt(plain.to_string()).to_base64(),
            "session_id": session.session_id(),
            "sender_key": sender_key,
            "device_id": "THEIRS",
            "m.relates_to": { "rel_type": "m.replace", "event_id": "$question" },
        });
        let key = serde_json::json!({
            "algorithm": "m.megolm.v1.aes-sha2",
            "room_id": target().0,
            "sender_key": sender_key,
            "session_id": session.session_id(),
            "session_key": inbound.export_at(0).unwrap().to_base64(),
            "sender_claimed_keys": {},
            "forwarding_curve25519_key_chain": [],
        });
        (sealed, serde_json::from_value(key).unwrap())
    }

    /// The edit comes before its key, and the room is opened as the sync
    /// brings it: whether the worker hears of the edit before or after, the
    /// quote follows, and the key asks the homeserver for nothing.
    #[tokio::test]
    async fn a_quote_on_screen_follows_an_edit_whose_key_comes_later() {
        for heard_before in [true, false] {
            let quoted = Quoted::new(true).await;
            assert_eq!(quoted.open().await, words("the words", 1, 0));
            let (sealed, key) = sealed_edit("$sealed", "secret");
            quoted.message(Some(sealed.clone())).await;
            quoted.sync(false, &[sealed]).await;
            if heard_before {
                quoted.until(|entry| entry.resolved_at.is_none()).await;
            }
            let _shown = quoted.show();
            quoted.until(|entry| entry.sealed.is_some()).await;
            assert_eq!(quoted.words(), "the words");
            let asked = quoted.asked().await;
            assert_eq!(asked.0, 2);
            quoted.import(sealed_edit("$another", "").1).await;
            quoted.import(key).await;
            quoted.until(|entry| entry.sealed.is_none()).await;
            assert_eq!(quoted.words(), "secret");
            assert_eq!(quoted.asked().await, asked);
        }
    }

    #[tokio::test]
    async fn a_quote_whose_edit_cannot_be_read_is_read_again() {
        let quoted = Quoted::new(true).await;
        let (sealed, key) = sealed_edit("$sealed", "secret");
        quoted.message(Some(sealed)).await;
        // `Quoted::new` left the message without an edit first in line.
        assert_eq!(quoted.open().await, words("the words", 1, 0));
        quoted.sync(true, &[]).await;
        assert_eq!(quoted.open().await, words("the words", 1, 1));
        assert_eq!(quoted.open().await, words("the words", 0, 0));
        // Its key comes while no timeline shows it.
        quoted.import(key).await;
        assert_eq!(quoted.open().await, words("secret", 0, 0));
        assert_eq!(quoted.open().await, words("secret", 0, 0));
        // What a sync skips is asked for, as ever.
        quoted.message(Some(edit("$later", "last words"))).await;
        quoted.sync(true, &[]).await;
        assert_eq!(quoted.open().await, words("last words", 1, 0));
    }

    #[tokio::test]
    async fn an_edit_deleted_before_its_key_comes_is_never_shown() {
        let quoted = Quoted::new(true).await;
        let (sealed, key) = sealed_edit("$sealed", "secret");
        quoted.open().await;
        quoted.message(Some(sealed)).await;
        quoted.sync(true, &[]).await;
        quoted.open().await;
        let _shown = quoted.show();
        quoted.until(|entry| entry.sealed.is_some()).await;
        quoted.message(None).await;
        hear(
            &quoted.replies.inner,
            Heard::Redacted {
                room_id: target().0,
                event_id: event_id!("$sealed").to_owned(),
                reason: None,
            },
        );
        quoted.until(|entry| entry.sealed.is_none()).await;
        quoted.import(key).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        quoted.until(|_| true).await;
        assert_eq!(quoted.words(), "the words");
    }

    #[tokio::test]
    async fn a_key_that_comes_while_the_quote_is_fetched_reads_its_edit() {
        for (session, again) in [("another", false), ("its key", true)] {
            let (replies, _interest, _) = running();
            let arrived = HashMap::from([(target().0, HashSet::from([session.to_owned()]))]);
            keys_arrived(&replies.inner, Some(arrived));
            let event = serde_json::json!({ "type": "m.room.message", "event_id": "$question" });
            finish(
                &replies.inner,
                &offline_client().await,
                target(),
                Outcome::Ready {
                    summary: summary("before the edit"),
                    edit: None,
                    sealed: Some(Box::new(Sealed {
                        event: TimelineEvent::from_plaintext(
                            Raw::new(&event).unwrap().cast_unchecked(),
                        ),
                        edits: Vec::new(),
                        sessions: HashSet::from(["its key".to_owned()]),
                    })),
                    settled: None,
                },
            )
            .await;
            let queued = !replies.inner.state.lock().unwrap().queue.is_empty();
            assert_eq!(queued, again, "{session}");
        }
    }

    #[tokio::test]
    async fn a_row_no_longer_shown_lets_its_fetch_go() {
        let (replies, mut interest, abort) = running();
        let kept = (
            owned_room_id!("!room:example.org"),
            event_id!("$kept").to_owned(),
        );
        {
            let mut state = replies.inner.state.lock().unwrap();
            let mut entry = Entry::new(2);
            entry.waiters = 1;
            state.entries.insert(kept.clone(), entry);
        }
        interest.targets.insert(kept.clone());
        // The row replying to the target is removed; the other stays.
        let shown: HashSet<OwnedEventId> = [kept.1.clone()].into();
        replies.keep_only(&mut interest, &target().0, &shown);
        assert!(abort.is_aborted(), "the fetch nobody shows ends");
        let state = replies.inner.state.lock().unwrap();
        assert!(!state.entries.contains_key(&target()));
        assert_eq!(state.entries[&kept].waiters, 1);
        drop(state);
        assert_eq!(interest.targets, [kept].into());
    }

    #[tokio::test]
    async fn a_timeline_closed_ends_the_fetch_only_it_asked_for() {
        let (replies, interest, abort) = running();
        drop(interest);
        assert!(abort.is_aborted());
        assert!(
            replies.inner.state.lock().unwrap().entries.is_empty(),
            "nothing resolved is kept"
        );
    }

    #[tokio::test]
    async fn the_worker_ends_when_nothing_is_kept() {
        let (replies, interest, _) = running();
        let client = offline_client().await;
        let me = user_id!("@me:example.org");
        drop(interest);
        let mut none = FuturesUnordered::new();
        assert!(start(&replies.inner, &client, me, &mut none).is_none());
        assert!(!replies.inner.state.lock().unwrap().started);
    }

    #[test]
    fn only_a_refusal_of_the_homeserver_is_a_failure_for_good() {
        assert!(matches!(failure(&error(404, "M_NOT_FOUND")), Outcome::Gone));
        assert!(matches!(failure(&error(403, "M_FORBIDDEN")), Outcome::Gone));
        // Any other refusal too, also one that stays: never tried forever.
        assert!(matches!(
            failure(&error(405, "M_UNRECOGNIZED")),
            Outcome::Gone
        ));
        assert!(matches!(failure(&error(410, "M_UNKNOWN")), Outcome::Gone));
        assert!(matches!(
            failure(&error(502, "M_UNKNOWN")),
            Outcome::Retry {
                after: None,
                local: false
            }
        ));
        assert!(matches!(
            failure(&error(408, "M_UNKNOWN")),
            Outcome::Retry {
                after: None,
                local: false
            }
        ));
        assert!(matches!(
            failure(&matrix_sdk::Error::UnknownError(Box::new(
                MismatchedEventError
            ))),
            Outcome::Gone
        ));
        assert!(matches!(
            failure(&matrix_sdk::Error::InsufficientData),
            Outcome::Retry { local: true, .. }
        ));
    }

    #[test]
    fn a_rate_limit_waits_as_long_as_the_homeserver_asks() {
        let limited = http_error(
            429,
            serde_json::json!({
                "errcode": "M_LIMIT_EXCEEDED",
                "error": "Too many requests",
                "retry_after_ms": 7000,
            }),
        );
        assert!(matches!(
            failure(&limited),
            Outcome::Retry { after: Some(after), local: false } if after == Duration::from_secs(7)
        ));
        // No longer than the app waits for any other request.
        let limited = http_error(
            429,
            serde_json::json!({
                "errcode": "M_LIMIT_EXCEEDED",
                "error": "Too many requests",
                "retry_after_ms": 9_007_199_254_740_991_u64,
            }),
        );
        assert!(matches!(
            failure(&limited),
            Outcome::Retry { after: Some(after), .. } if after == LONGEST_ASKED
        ));
        // The context is asked for after any 403 or 404, whatever its code.
        assert!(refused(&error(404, "M_UNKNOWN")));
        assert!(refused(&error(403, "M_FORBIDDEN")));
        assert!(!refused(&error(429, "M_LIMIT_EXCEEDED")));
        // A network that wants a sign-in first answers for the homeserver.
        for status in [401, 403, 404, 511] {
            let page = answered_with(status, "<!DOCTYPE html><html>Sign in</html>");
            assert!(!refused(&page));
            assert!(matches!(
                failure(&page),
                Outcome::Retry { local: false, .. }
            ));
        }
    }
}
