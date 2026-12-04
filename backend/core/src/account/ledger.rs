//! Each room's unread state, worked out in one place from one consistent
//! look at the room.
//!
//! # The look
//!
//! A room is looked at in a single pass over the events its event cache holds
//! in memory, newest first, under the lock the SDK holds while it applies a
//! sync response or a page of history to the room. Inside that pass the
//! backend also reads the SDK's read receipt for the room (its "latest active"
//! receipt, which the SDK chooses under the same lock as it changes the
//! events) and the homeserver's counts. So the events, the receipt they are
//! counted from and the counts the homeserver sent belong together: the SDK
//! takes in the homeserver's counts and the account's receipts before it hands
//! the response's events to the event cache, so what the pass reads of them is
//! never older than the events it sees. A receipt that is newer than the
//! events can only mark more as read, which a read does anyway.
//!
//! # The ledger
//!
//! What the look finds unread is kept per room in a ledger: each unread
//! message (or edit of a read message that names the user) with what it adds
//! to the counts, by this device's rules. The counts shown are the sum of the
//! ledger. Three cases:
//!
//! - **Complete**: the look reached the receipt (or a message of the
//!   account's own, which reads what came before it, or the room's start). Everything after the
//!   receipt was looked at, so the ledger becomes exactly what the look found.
//! - **Complete through the ledger**: the look did not reach the receipt, but
//!   it reached the newest event of the last complete look, for the same
//!   receipt and the same rules. Everything before that event is in the
//!   ledger already; everything after it was looked at. The counts are exact
//!   again, and the history does not have to be fetched back to the receipt:
//!   only the part a gap in the sync skipped.
//! - **Behind**: neither (the device was away, a busy room got more than a
//!   sync brings back, or the SDK unloaded what it held). The SDK unloads the
//!   events before a gap, but the ledger keeps the messages found before, so
//!   what is shown is the ledger joined with what the look found, and never
//!   less than the homeserver's counts (see below). The ledger is no more
//!   than what is really unread (every entry was found unread, and stays
//!   until it is read or removed), and it never goes down while the room is
//!   behind. The history is fetched back to the receipt meanwhile (or to the
//!   last complete look), and the counts climb as it comes in.
//!
//! Entries leave the ledger only for a reason the user can see: the receipt
//! moved (the room was read, here or elsewhere), a thread's receipt moved or
//! the account replied in the thread, the message was redacted, edited or
//! decrypted into something that counts differently, or the rules, the
//! account's name or the room's power levels changed. So the counts a room
//! shows never step back without such a reason.
//!
//! # The homeserver's counts
//!
//! The homeserver's counts are in its own units (its push rules, not this
//! device's; Tuwunel and Continuwuity count redacted messages and messages
//! they deliver only with the next sync), so they never raise a count the
//! events give once they are all there. Until then (a room that is behind,
//! encrypted or not, waiting for its history or past the most one receipt
//! may fetch, and a room not counted yet) a room shows what its events give
//! and, on top of that, the homeserver's notification and highlight counts
//! as the SDK holds them less what the events held account for (what the
//! homeserver's push rules make of them), its highlights only where
//! messages that name the user show at all (`unread::floor`): v1.9.3's
//! fallback, so no unread room shows zero and no mention is hidden while
//! the history is missing. When the history makes the room exact, a
//! homeserver that counted more gives way to the exact count.
//!
//! # One writer per room
//!
//! A room is counted under its own lock, and what is counted is published
//! before the lock is let go, so the counts every consumer reads (the room
//! list, a room's details, the account's totals, the inbox) come in the order
//! they were counted, and each change of a room is counted once.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    hash::{DefaultHasher, Hash, Hasher},
    sync::{Arc, Mutex},
    time::Duration,
};

use dirac_protocol::rooms::{ServerUnread, Unread};
use futures_util::{FutureExt, StreamExt, stream};
use matrix_sdk::{
    Client, Room, RoomState, SendOutsideWasm, SyncOutsideWasm,
    event_cache::{PaginationStatus, RoomEventCache},
    executor::{AbortHandle, spawn},
    ruma::{
        EventId, OwnedEventId, OwnedRoomId, OwnedUserId, RoomId,
        events::{
            receipt::{ReceiptThread, ReceiptType},
            relation::RelationType,
            room::power_levels::RoomPowerLevels,
        },
    },
    sleep::sleep,
    sync::RoomUpdates,
};
use tokio::sync::{
    broadcast::{self, error::RecvError},
    oneshot, watch,
};

use super::{
    Active,
    matching::{Matcher, Me, same_room_notifiers},
    unread::{
        self, Counted, Counts, Edit, EditMemo, Fallback, Revision, RoomKind, Rules, SCAN_LIMIT,
        Tallied, Tally, Unknown, is_join, is_notice, latest_revision, level_of, peek, pushed,
        read_up_to, redaction_target, sdk_counts, server_counts, specials_shown, thread_root,
        ts_of, with_unknown,
    },
};
use crate::util::{BoxStream, boxed};

/// What a room's entries were counted by. When any of it changes, the
/// entries count for nothing any more.
#[derive(Clone)]
struct Basis {
    rules: Arc<Rules>,
    name: Option<String>,
    power: Option<Arc<RoomPowerLevels>>,
    kind: RoomKind,
}

impl Basis {
    fn same(&self, other: &Basis) -> bool {
        Arc::ptr_eq(&self.rules, &other.rules)
            && self.name == other.name
            && same_room_notifiers(self.power.as_deref(), other.power.as_deref())
            && self.kind == other.kind
    }
}

/// Where the room was read up to: the SDK's receipt, and the account's
/// receipts for the room as a whole (which can name a thread reply, which
/// the SDK does not count from). Taken from the receipts alone, so that it
/// moves only when they do, not when their events are unloaded.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Position {
    receipt: Option<OwnedEventId>,
    unthreaded: Vec<OwnedEventId>,
}

/// What the room's unread state is made of; see the module's documentation.
#[derive(Default)]
pub(crate) struct Ledger {
    basis: Option<Basis>,
    position: Option<Position>,
    /// The unread messages, by event (an edit of a read message by the
    /// message it edits).
    entries: HashMap<OwnedEventId, Counted>,
    /// The newest event when the entries were last complete, for the same
    /// position and basis.
    exact_at: Option<OwnedEventId>,
    /// What the edits of read messages added, for the redactions in `memo_redacted`.
    edit_memo: EditMemo,
    /// The redactions the look met when `edit_memo` was made: one more may
    /// take back a revision of the chain.
    memo_redacted: u64,
    /// The times of the events of the receipts for the room as a whole, as
    /// found while the events were held: a receipt's own time, which stands
    /// in for an event no longer held, differs.
    read_at: HashMap<OwnedEventId, u64>,
    /// The receipts for the room as a whole as the last count read them:
    /// the times of their events, where it found them, serve the next.
    reads: Option<Vec<WholeRead>>,
    /// The receipts for the room as a whole (sorted) when a look last met
    /// one's event: the thread replies kept since are after it.
    ordered_for: Option<Vec<OwnedEventId>>,
    /// The homeserver's counts the last count went by, and what the thread
    /// replies read since it gave them pushed: it still counts those until
    /// it counts again, so they are still taken off what it counted beyond
    /// the events (`room_fallback`).
    server_seen: Option<ServerUnread>,
    read_pushes: Counts,
}

/// How far back the room's own timeline was looked at.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stop {
    /// To the receipt.
    Receipt,
    /// To a message of the account's own, which reads what came before it.
    Own,
    /// To the room's start, which the device holds: nothing came before.
    Start,
    /// To the oldest event held: the room is behind.
    Held,
}

/// An event of the room's own timeline, as the look found it.
struct Entry {
    ts: Option<u64>,
    id: Option<OwnedEventId>,
    tallied: Tallied,
    revision: Option<(u64, OwnedEventId)>,
    encrypted: bool,
    /// What the homeserver's push rules make of it.
    pushed: Counts,
}

/// A reply in a thread, as the look found it.
struct Reply {
    id: Option<OwnedEventId>,
    ts: u64,
    own: bool,
    revision: Option<(u64, OwnedEventId)>,
    counts: Counts,
    encrypted: bool,
    /// What the homeserver's push rules make of it.
    pushed: Counts,
    /// Met before the newest event of the last complete look: newer.
    fresh: bool,
}

/// One look at the room; see the module's documentation.
struct Look {
    receipt: Option<OwnedEventId>,
    server: ServerUnread,
    /// The fully-read marker's event is held.
    fully_read_held: bool,
    /// The fully-read marker is at or after the newest message of the
    /// room's own timeline.
    fully_read_newest: bool,
    /// The look met the fully-read marker's event before it reached the
    /// receipt: the room's own timeline is read up to it, as v1.9.3 had it
    /// (`isLocallyUnread`). Thread replies go by their receipts only.
    fully_read_main: bool,
    /// v1.9.3's `roomHaveUnread`: the newest message of the room's own
    /// timeline held (`is_notice`) is read neither by the account's receipt
    /// nor by the fully-read marker, nor the account's own. `None`: none is
    /// held.
    latest_unread: Option<bool>,
    newest: Option<OwnedEventId>,
    stop: Stop,
    /// The look met the newest event of the last complete look.
    met_exact: bool,
    /// The room's own timeline, newest first, back to where it stopped.
    main: Vec<Entry>,
    replies: BTreeMap<OwnedEventId, Vec<Reply>>,
    /// The account's receipts for the room as a whole that the look met:
    /// (time, names a thread reply).
    found: Vec<(u64, bool)>,
    /// The look met the event of a receipt for the room as a whole, and
    /// everything after it: thread replies it did not meet are before it.
    read_met: bool,
    /// The look met every event back to the room's start, which the device
    /// holds: no thread reply was left out.
    to_start: bool,
    /// The look met every event back to the account's join: nothing before
    /// it was ever unread for the account, thread replies included.
    to_join: bool,
    /// Entries of the ledger whose events the look met.
    met: HashSet<OwnedEventId>,
    /// Events that the redactions the look met remove.
    redacted: HashSet<OwnedEventId>,
}

/// Looks at the room once; see the module's documentation. `unthreaded`:
/// the account's receipts for the room as a whole, whose events the look
/// tells apart; `known`: the ledger's entries; `fully_read`: the event of
/// the room's fully-read marker.
async fn look(
    room: &Room,
    cache: &RoomEventCache,
    tally: &Tally<'_>,
    unthreaded: &[OwnedEventId],
    known: &HashSet<OwnedEventId>,
    exact_at: Option<&EventId>,
    fully_read: Option<&EventId>,
) -> Look {
    let user = room.own_user_id().as_str();
    let mut look = Look {
        receipt: None,
        server: ServerUnread::default(),
        fully_read_held: false,
        fully_read_newest: false,
        fully_read_main: false,
        latest_unread: None,
        newest: None,
        stop: Stop::Held,
        met_exact: false,
        main: Vec::new(),
        replies: BTreeMap::new(),
        found: Vec::new(),
        read_met: false,
        to_start: false,
        to_join: false,
        met: HashSet::new(),
        redacted: HashSet::new(),
    };
    let mut wanted: HashSet<&EventId> = unthreaded.iter().map(AsRef::as_ref).collect();
    // The edits seen so far, newer than what comes next, by the message they
    // edit.
    let mut revisions: HashMap<OwnedEventId, Vec<Revision>> = HashMap::new();
    let mut first = true;
    let mut main_done = false;
    // A message of the room's own timeline was met, newest first.
    let mut met_message = false;
    // A receipt for the room as a whole was met: everything older is read,
    // thread replies too.
    let mut room_read = false;
    let mut past = 0;
    // Whether the events held reach back to the room's start. The SDK sets
    // this when a fetch of history reaches the start, and clears it under
    // the same lock as it unloads events, so read here it belongs to the
    // events the look sees.
    let pagination = cache.pagination();
    let at_start = || {
        matches!(
            pagination.status().get(),
            PaginationStatus::Idle {
                hit_timeline_start: true
            }
        )
    };
    let mut start = false;
    let cut = cache
        .rfind_map_event_in_memory_by(|event| {
            if first {
                first = false;
                look.receipt = room.read_receipts().latest_active.map(|r| r.event_id);
                look.server = server_counts(room);
                look.newest = event.event_id().map(ToOwned::to_owned);
                start = at_start();
            }
            if main_done {
                past += 1;
                if room_read || past > SCAN_LIMIT {
                    return Some(());
                }
            }
            let id = event.event_id();
            if let Some(id) = id
                && known.contains(id)
            {
                look.met.insert(id.to_owned());
            }
            let peeked = peek(event);
            if id.is_some() && id == fully_read {
                look.fully_read_held = true;
                look.fully_read_newest |= !met_message;
                look.fully_read_main |= !main_done;
            }
            if look.latest_unread.is_none()
                && let Some(peek) = peeked.as_ref().filter(|peek| is_notice(peek))
            {
                let read = main_done
                    || look.fully_read_main
                    || peek.sender == user
                    || id.is_some_and(|id| {
                        wanted.contains(id) || look.receipt.as_deref() == Some(id)
                    });
                look.latest_unread = Some(!read);
            }
            met_message |= peeked.as_ref().is_some_and(is_notice);
            if !main_done && id.is_some() && id == exact_at {
                look.met_exact = true;
            }
            if let Some(id) = id
                && wanted.remove(id)
            {
                // A receipt of the account's for the room as a whole: this
                // event and everything before it is read, whatever the SDK's
                // own receipt says yet (it can wait for its event).
                room_read = true;
                look.read_met = true;
                if let Some(ts) = peeked.as_ref().and_then(|p| p.origin_server_ts) {
                    let reply = peeked.as_ref().is_some_and(|p| thread_root(p).is_some());
                    look.found.push((ts, reply));
                }
                if !main_done {
                    look.stop = Stop::Receipt;
                    main_done = true;
                }
                return None;
            }
            if peeked
                .as_ref()
                .is_some_and(|peek| peek.sender == user && is_join(peek))
            {
                // The account's join: nothing before it was ever unread for
                // the account, and the look goes no further.
                look.to_join = true;
                room_read = true;
                if !main_done {
                    look.stop = Stop::Own;
                    main_done = true;
                }
                return None;
            }
            if !main_done && look.receipt.is_some() && id == look.receipt.as_deref() {
                look.stop = Stop::Receipt;
                main_done = true;
                return None;
            }
            let peek = peeked?;
            if let Some(target) = redaction_target(&peek) {
                look.redacted.insert(target);
            }
            if let Some((target, revision)) = Revision::of(event, &peek) {
                revisions.entry(target).or_default().push(revision);
            }
            let bundled = Revision::bundled(&peek);
            let held = id.and_then(|id| revisions.get(id));
            let revision = latest_revision(&peek, held.into_iter().flatten().chain(&bundled));
            let used = revision.map(|r| (r.ts, r.id.clone()));
            if let Some(root) = thread_root(&peek) {
                if let Some(ts) = peek.origin_server_ts {
                    let own = peek.sender == user;
                    let counts = match tally.event(event, &peek, revision) {
                        Tallied::Counts(counts) if !own => counts,
                        _ => Counts::default(),
                    };
                    look.replies.entry(root).or_default().push(Reply {
                        id: id.map(ToOwned::to_owned),
                        ts,
                        own,
                        revision: used,
                        counts,
                        encrypted: peek.kind == "m.room.encrypted",
                        pushed: if own {
                            Counts::default()
                        } else {
                            pushed(event, &peek)
                        },
                        fresh: exact_at.is_some() && !look.met_exact,
                    });
                }
                return None;
            }
            if main_done {
                return None;
            }
            if peek.sender == user {
                look.stop = Stop::Own;
                main_done = true;
                return None;
            }
            if look.fully_read_main {
                return None;
            }
            look.main.push(Entry {
                ts: peek.origin_server_ts,
                id: id.map(ToOwned::to_owned),
                tallied: tally.event(event, &peek, revision),
                revision: used,
                encrypted: peek.kind == "m.room.encrypted",
                pushed: pushed(event, &peek),
            });
            None
        })
        .await;
    if first {
        // Nothing held at all.
        look.receipt = room.read_receipts().latest_active.map(|r| r.event_id);
        look.server = server_counts(room);
        start = at_start();
    }
    // Every event held was looked at, back to the room's start.
    look.to_start = start && matches!(cut, Ok(None));
    if look.stop == Stop::Held && start && !main_done {
        // Every event of the room's own timeline was looked at.
        look.stop = Stop::Start;
    }
    // A replacement held before the message it replaces (delivered out of
    // order) was not seen yet when the message was: such a message is
    // counted again as its latest revision reads.
    let later = |id: &Option<OwnedEventId>, used: &Option<(u64, OwnedEventId)>| {
        let held = id.as_ref().and_then(|id| revisions.get(id))?;
        held.iter()
            .any(|r| {
                used.as_ref()
                    .is_none_or(|(ts, id)| (r.ts, &r.id) > (*ts, id))
            })
            .then(|| id.clone())
            .flatten()
    };
    let mut again: HashSet<OwnedEventId> = look
        .main
        .iter()
        .filter(|entry| matches!(entry.tallied, Tallied::Counts(_)))
        .filter_map(|entry| later(&entry.id, &entry.revision))
        .collect();
    again.extend(
        look.replies
            .values()
            .flatten()
            .filter(|reply| !reply.own)
            .filter_map(|reply| later(&reply.id, &reply.revision)),
    );
    if again.is_empty() {
        return look;
    }
    // Where each of them is in the look, and their events: one more pass
    // over what is held, however many there are.
    let mut main_at: HashMap<OwnedEventId, usize> = HashMap::new();
    for (index, entry) in look.main.iter().enumerate() {
        if let Some(id) = entry.id.as_ref().filter(|id| again.contains(*id)) {
            main_at.insert(id.clone(), index);
        }
    }
    let mut reply_at: HashMap<OwnedEventId, (OwnedEventId, usize)> = HashMap::new();
    for (root, replies) in &look.replies {
        for (index, reply) in replies.iter().enumerate() {
            if let Some(id) = reply.id.as_ref().filter(|id| again.contains(*id)) {
                reply_at.insert(id.clone(), (root.clone(), index));
            }
        }
    }
    let mut events = Vec::new();
    let mut wanted = again.clone();
    let _ = cache
        .rfind_map_event_in_memory_by(|event| {
            tracing::trace!(target: "dirac::cost", "event looked up");
            if let Some(id) = event.event_id()
                && wanted.remove(id)
            {
                events.push(event.clone());
            }
            wanted.is_empty().then_some(())
        })
        .await;
    // Unloaded since the look: from the store.
    for id in wanted {
        if let Ok(Some(event)) = cache.find_event(&id).await {
            events.push(event);
        }
    }
    for event in events {
        let Some(id) = event.event_id().map(ToOwned::to_owned) else {
            continue;
        };
        let Some(peek) = peek(&event) else {
            continue;
        };
        let bundled = Revision::bundled(&peek);
        let held = revisions.get(&id).into_iter().flatten();
        let revision = latest_revision(&peek, held.chain(&bundled));
        let Tallied::Counts(counts) = tally.event(&event, &peek, revision) else {
            continue;
        };
        let used = revision.map(|r| (r.ts, r.id.clone()));
        if let Some(&index) = main_at.get(&id) {
            let entry = &mut look.main[index];
            entry.tallied = Tallied::Counts(counts);
            entry.revision = used.clone();
        }
        if let Some((root, index)) = reply_at.get(&id)
            && let Some(reply) = look
                .replies
                .get_mut(root)
                .and_then(|replies| replies.get_mut(*index))
        {
            reply.counts = counts;
            reply.revision = used;
        }
    }
    look
}

/// One of the account's receipts for the room as a whole, public or
/// private.
#[derive(Clone, PartialEq, Eq)]
struct WholeRead {
    event_id: OwnedEventId,
    /// The time of its event, when the event is held.
    event_ts: Option<u64>,
    /// The receipt's own time.
    receipt_ts: Option<u64>,
}

/// The account's receipts for the room as a whole. The time of an event
/// is looked up only when it is not known yet: from `read_at`, or from
/// `before` when that found the event held.
async fn whole_reads(
    room: &Room,
    cache: &RoomEventCache,
    read_at: &HashMap<OwnedEventId, u64>,
    before: &[WholeRead],
) -> Vec<WholeRead> {
    let user = room.own_user_id();
    let found = futures_util::future::join_all([ReceiptType::Read, ReceiptType::ReadPrivate].map(
        |kind| async move {
            room.load_user_receipt(kind, &ReceiptThread::Unthreaded, user)
                .await
        },
    ))
    .await;
    let mut reads = Vec::new();
    for (event_id, receipt) in found.into_iter().filter_map(|found| found.ok().flatten()) {
        let known = read_at.get(&event_id).copied().or_else(|| {
            before
                .iter()
                .find(|read| read.event_id == event_id)
                .and_then(|read| read.event_ts)
        });
        let event_ts = match known {
            Some(ts) => Some(ts),
            None => match cache.find_event(&event_id).await {
                Ok(Some(event)) => ts_of(&event),
                _ => None,
            },
        };
        reads.push(WholeRead {
            event_id,
            event_ts,
            receipt_ts: receipt.ts.map(|ts| ts.0.into()),
        });
    }
    reads
}

fn event_ids(reads: &[WholeRead]) -> Vec<OwnedEventId> {
    reads.iter().map(|read| read.event_id.clone()).collect()
}

/// What one count of a room gives.
#[derive(Clone, Debug)]
pub(crate) struct Counting {
    pub counts: Counts,
    pub kind: RoomKind,
    /// The unread messages, oldest first.
    pub entries: Arc<Vec<Counted>>,
    /// The room is behind and its history is being fetched: it shows what
    /// it found so far, and it is not known to be read.
    pub behind: bool,
    /// What the homeserver counted that the events do not account for,
    /// shown on top of `counts` after the room's rules (`as_unread`): once
    /// the room is exact, the count can go down to what the events give.
    pub unknown: Unknown,
    pub server: ServerUnread,
    /// v1.9.3's `roomHaveUnread`: the newest message of the room's own
    /// timeline is unread (`Look::latest_unread`).
    pub latest_unread: bool,
    /// The rules it was counted by.
    pub rules: Arc<Rules>,
}

/// Where paging a room back stops: at the newest event of the last
/// complete look, or where the room was read as a whole (an account's
/// receipt for the room as a whole: every thread reply before it is read
/// too), or, for a room without one, at its start. The SDK's receipt, or a
/// message of the account's own, reads only the room's own timeline: its
/// threads may have unread replies before it.
#[derive(Clone, PartialEq, Eq)]
struct Target {
    receipt: Option<OwnedEventId>,
    unthreaded: Vec<OwnedEventId>,
    exact_at: Option<OwnedEventId>,
    me: OwnedUserId,
    /// The room's latest activity: the latest is paged back first.
    priority: u64,
}

impl Target {
    async fn reached(&self, cache: &RoomEventCache) -> bool {
        let found = cache
            .rfind_map_event_in_memory_by(|event| {
                let id = event.event_id()?;
                (Some(id) == self.exact_at.as_deref()
                    || self.unthreaded.iter().any(|read| read == id))
                .then_some(())
            })
            .await;
        matches!(found, Ok(Some(())))
            || matches!(
                cache.pagination().status().get(),
                PaginationStatus::Idle {
                    hit_timeline_start: true
                }
            )
    }
}

/// How many events of history are fetched at most for one receipt of a
/// room: past it, the room shows what was found, and the homeserver's
/// counts it does not account for, until it is read or the user scrolls
/// back.
const CHASE_EVENTS: usize = 1000;
/// How many events one page asks for. Homeservers may send fewer.
const CHASE_PAGE: u16 = 100;
/// How many pages are asked for at most for one receipt. Pages can hold no
/// events at all: the SDK loads what it stored in pieces, one per sync, and
/// a piece can be empty once the events in it came again with a later page;
/// so the limit that matters is the one on events.
const CHASE_PAGES: u32 = 50;
/// How many rooms are paged back at once.
const CHASES_AT_ONCE: usize = 2;
/// How long one call for a page may take at most. A call that takes longer
/// is given up as a failure (the network): its slot goes to other rooms,
/// and it is tried again after a while.
const CALL_AT_MOST: Duration = Duration::from_secs(30);
/// How long the pacer leaves between two pages of history, across rooms.
const PAGE_EVERY: Duration = Duration::from_secs(1);
/// How long history waits after something the user did in a timeline.
const QUIET_AFTER_USER: Duration = Duration::from_secs(3);
/// How long one thing the user does holds history at most.
const HOLD_AT_MOST: Duration = Duration::from_secs(30);
/// How long a page waits at most before it goes ahead of rooms with newer
/// activity.
const WAITS_AT_MOST: Duration = Duration::from_secs(60);
/// How long a room waits after paging back failed before it is tried
/// again; it doubles with each failure in a row, up to
/// sixty times as long (ten minutes).
const RETRY_AFTER: Duration = Duration::from_secs(10);

/// When pages of history for the counts may be fetched: once the room list
/// is loaded and the sync has settled, one page at a time every
/// `interval` across all rooms, never while the user is doing something in
/// a timeline (and for a while after), the room with the latest activity
/// first.
///
/// One task hands out the turns (`dispatch`): it alone waits for what
/// holds pages back, and it wakes only the page whose turn it is, so a
/// page waiting costs nothing while others go, however many rooms wait.
pub(crate) struct Pacer {
    interval: Duration,
    /// How many pages may be under way at once, and how many are.
    at_once: usize,
    running: Mutex<usize>,
    open: watch::Sender<bool>,
    /// Whether the room list has been shown since the account started (or
    /// waited for long enough): what readies rooms waits for it too.
    settled: watch::Sender<bool>,
    /// Whether the counts may read the stores: not from the start of the
    /// account until the room list has been shown (`book_task`).
    counting: watch::Sender<bool>,
    /// Whether a page said it shows the room list.
    shown: watch::Sender<bool>,
    /// Timeline actions under way, by number, with when each started, and
    /// when the last one ended (ms).
    acting: Mutex<(HashMap<u64, u64>, u64)>,
    actions: std::sync::atomic::AtomicU64,
    /// How long one action holds history at most: a timeline that never
    /// finishes building holds it no longer.
    hold_at_most: Duration,
    /// Pages waiting: one per room.
    waiting: Mutex<Waiting>,
    arrivals: std::sync::atomic::AtomicU64,
    /// How long a page waits before it goes ahead of newer activity.
    waits_at_most: Duration,
    /// What may let a page go: wakes the dispatcher, and only it.
    changed: tokio::sync::Notify,
    /// The dispatcher, once a page waited; and whether turns stopped for
    /// good (`Pacer::stop`): no dispatcher starts after that.
    dispatcher: Mutex<(Option<AbortHandle>, bool)>,
    /// Rooms whose timeline the user has open: not paged back for the
    /// counts (the timeline pages back itself, and the user reads it). Each
    /// with how many views it has, and what wakes its worker when the last
    /// one ends.
    viewed: Mutex<HashMap<OwnedRoomId, (u32, Arc<tokio::sync::Notify>)>>,
    /// Each room's turn to page its history for the counts or to build a
    /// timeline of it, never both at once, with how many pages the counts
    /// fetched of it (`Pacer::building`).
    paging: Mutex<HashMap<OwnedRoomId, Paging>>,
    /// Where a room the user closed is announced, to be counted again.
    closed: broadcast::Sender<OwnedRoomId>,
}

/// The pages waiting for their turn, each by its key: (priority, order of
/// arrival reversed), so the last key goes first. Kept in order by key and
/// by age as well, so finding the page whose turn it is costs no pass over
/// all of them, however many rooms wait.
#[derive(Default)]
struct Waiting {
    /// By key, with when each began to wait (ms), its room, and where its
    /// turn is handed to it.
    by_key: BTreeMap<(u64, u64), (u64, OwnedRoomId, oneshot::Sender<Slot>)>,
    /// By when each began to wait, then by arrival.
    by_age: BTreeMap<(u64, u64), (u64, u64)>,
    by_room: HashMap<OwnedRoomId, (u64, u64)>,
}

impl Waiting {
    /// Adds a page of the room, in place of the room's page waiting, which
    /// then gets no turn.
    fn insert(
        &mut self,
        key: (u64, u64),
        since: u64,
        room_id: &RoomId,
        turn: oneshot::Sender<Slot>,
    ) {
        if let Some(old) = self.by_room.get(room_id).copied() {
            self.remove(old);
        }
        self.by_key.insert(key, (since, room_id.to_owned(), turn));
        self.by_age.insert((since, u64::MAX - key.1), key);
        self.by_room.insert(room_id.to_owned(), key);
    }

    fn remove(&mut self, key: (u64, u64)) -> Option<oneshot::Sender<Slot>> {
        let (since, room_id, turn) = self.by_key.remove(&key)?;
        self.by_age.remove(&(since, u64::MAX - key.1));
        if self.by_room.get(&room_id) == Some(&key) {
            self.by_room.remove(&room_id);
        }
        Some(turn)
    }

    fn is_empty(&self) -> bool {
        self.by_key.is_empty()
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.by_key.len()
    }

    /// The page whose turn it is: the one that waited longest once it
    /// waited `long` (ms); else the one with the latest activity.
    fn first(&self, now: u64, long: u64) -> Option<(u64, u64)> {
        match self.by_age.iter().next() {
            Some((&(since, _), &key)) if since + long <= now => Some(key),
            _ => self.by_key.keys().next_back().copied(),
        }
    }
}

fn now_ms() -> u64 {
    matrix_sdk::ruma::MilliSecondsSinceUnixEpoch::now().0.into()
}

impl Pacer {
    fn new(interval: Duration, closed: broadcast::Sender<OwnedRoomId>) -> Self {
        Self {
            interval,
            at_once: CHASES_AT_ONCE,
            running: Mutex::default(),
            viewed: Mutex::default(),
            paging: Mutex::default(),
            closed,
            open: watch::channel(true).0,
            settled: watch::channel(false).0,
            counting: watch::channel(true).0,
            shown: watch::channel(false).0,
            acting: Mutex::default(),
            actions: std::sync::atomic::AtomicU64::new(0),
            hold_at_most: HOLD_AT_MOST,
            waiting: Mutex::default(),
            arrivals: std::sync::atomic::AtomicU64::new(0),
            waits_at_most: WAITS_AT_MOST,
            changed: tokio::sync::Notify::new(),
            dispatcher: Mutex::default(),
        }
    }

    /// Lets pages go, or holds them all.
    pub fn set_open(&self, open: bool) {
        self.open.send_replace(open);
        self.changed.notify_one();
    }

    /// Marks the room list shown: the counts read the stores again, and
    /// what readies rooms or fetches history may go.
    fn settle(&self) {
        self.counting.send_replace(true);
        self.settled.send_replace(true);
    }

    /// Closes the counts and the history until the page shows the room
    /// list (`open_when_shown`): the account just started.
    pub fn close_for_login(&self) {
        self.set_open(false);
        self.counting.send_replace(false);
    }

    /// A page shows the room list.
    pub fn list_shown(&self) {
        self.shown.send_replace(true);
    }

    /// Whether the counts may read the stores now.
    fn counting(&self) -> bool {
        *self.counting.borrow()
    }

    /// Waits until the room list has been shown once, so that nothing
    /// fetched or read competes with what brings the list to the screen.
    pub async fn settled(&self) {
        let mut settled = self.settled.subscribe();
        let _ = settled.wait_for(|settled| *settled).await;
    }

    /// Waits until pages may go.
    async fn opened(&self) {
        let mut open = self.open.subscribe();
        let _ = open.wait_for(|open| *open).await;
    }

    /// Keeps the room from being paged back for the counts while the
    /// returned guard lives.
    pub fn viewing(self: &Arc<Self>, room_id: &RoomId) -> Viewing {
        self.viewed
            .lock()
            .unwrap()
            .entry(room_id.to_owned())
            .or_insert_with(|| (0, Arc::default()))
            .0 += 1;
        // A page for the counts under way gives way to the open room.
        let opened = self
            .paging
            .lock()
            .unwrap()
            .get(room_id)
            .map(|paging| paging.opened.clone());
        if let Some(opened) = opened {
            opened.notify_waiters();
        }
        Viewing(self.clone(), room_id.to_owned())
    }

    /// Waits until no page of the room's history for the counts is under
    /// way, and keeps one from starting while the returned guard lives;
    /// with how many the counts fetched so far. A timeline built before the
    /// counts fetched a page of its room is built again (`Active::timeline`):
    /// one that took in pages it did not ask for was seen to show the "New
    /// messages" line in the middle of the new messages, and to open there.
    pub async fn building(&self, room_id: &RoomId) -> (tokio::sync::OwnedMutexGuard<()>, u64) {
        let lock = self.paging_lock(room_id);
        let guard = lock.lock_owned().await;
        (guard, self.pages_of(room_id))
    }

    /// How many pages of the room's history the counts fetched.
    pub fn pages_of(&self, room_id: &RoomId) -> u64 {
        self.paging
            .lock()
            .unwrap()
            .get(room_id)
            .map_or(0, |paging| paging.pages)
    }

    /// The room's turn to page its history for the counts, counted as a
    /// page fetched; with what tells when the room is opened meanwhile.
    async fn paging_turn(
        &self,
        room_id: &RoomId,
    ) -> (tokio::sync::OwnedMutexGuard<()>, Arc<tokio::sync::Notify>) {
        let guard = self.paging_lock(room_id).lock_owned().await;
        let mut paging = self.paging.lock().unwrap();
        let paging = paging.entry(room_id.to_owned()).or_default();
        paging.pages += 1;
        (guard, paging.opened.clone())
    }

    fn paging_lock(&self, room_id: &RoomId) -> Arc<tokio::sync::Mutex<()>> {
        self.paging
            .lock()
            .unwrap()
            .entry(room_id.to_owned())
            .or_default()
            .turn
            .clone()
    }

    fn viewed(&self, room_id: &RoomId) -> bool {
        self.viewed.lock().unwrap().contains_key(room_id)
    }

    /// What wakes the room's worker once the user no longer has the room
    /// open; `None` when it is not open.
    fn view_ends(&self, room_id: &RoomId) -> Option<Arc<tokio::sync::Notify>> {
        self.viewed
            .lock()
            .unwrap()
            .get(room_id)
            .map(|(_, ends)| ends.clone())
    }

    /// Holds history while the returned guard lives, and for a while after.
    pub fn acting(self: &Arc<Self>) -> Acting {
        let action = self
            .actions
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.acting.lock().unwrap().0.insert(action, now_ms());
        Acting(self.clone(), action)
    }

    /// Stops handing out turns, for good: the account stopped.
    fn stop(&self) {
        let mut dispatcher = self.dispatcher.lock().unwrap();
        dispatcher.1 = true;
        if let Some(dispatcher) = dispatcher.0.take() {
            dispatcher.abort();
        }
    }

    /// Waits until a page of history for the room may be fetched, and holds
    /// one of the places for a page under way until the returned guard
    /// goes: a page that has its turn starts at once, so pages never bunch
    /// up behind a full set of pages under way, nor start while the user
    /// acts. A room waits once: a newer page of the room takes the place of
    /// one waiting, which then gets no turn (`None`). A page that stops
    /// waiting leaves the queue.
    async fn turn(self: &Arc<Self>, room_id: &RoomId, priority: u64) -> Option<Slot> {
        self.dispatch_once();
        let arrival = self
            .arrivals
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let key = (priority, u64::MAX - arrival);
        let (turn, given) = oneshot::channel();
        self.waiting
            .lock()
            .unwrap()
            .insert(key, now_ms(), room_id, turn);
        self.changed.notify_one();
        struct Leave<'a>(&'a Pacer, (u64, u64));
        impl Drop for Leave<'_> {
            fn drop(&mut self) {
                self.0.waiting.lock().unwrap().remove(self.1);
            }
        }
        let _leave = Leave(self, key);
        given.await.ok()
    }

    /// Starts the dispatcher, unless it runs.
    fn dispatch_once(self: &Arc<Self>) {
        let mut dispatcher = self.dispatcher.lock().unwrap();
        let (running, stopped) = &mut *dispatcher;
        if running.is_none() && !*stopped {
            let pacer = self.clone();
            *running = Some(spawn(async move { pacer.dispatch().await }).abort_handle());
        }
    }

    /// Waits for a change, or this long at most.
    async fn changed_within(
        notified: std::pin::Pin<&mut tokio::sync::futures::Notified<'_>>,
        ms: u64,
    ) {
        let quiet = sleep(Duration::from_millis(ms));
        futures_util::pin_mut!(quiet);
        futures_util::future::select(notified, quiet).await;
    }

    /// Hands out the turns, one page at a time, to the page whose turn it
    /// is, and to no other.
    async fn dispatch(self: Arc<Self>) {
        let mut next = 0;
        loop {
            let notified = self.changed.notified();
            futures_util::pin_mut!(notified);
            notified.as_mut().enable();
            if !*self.open.borrow() || self.waiting.lock().unwrap().is_empty() {
                notified.await;
                continue;
            }
            let now = now_ms();
            let hold = self.hold_at_most.as_millis() as u64;
            let (held_until, ended) = {
                let acting = self.acting.lock().unwrap();
                let until = acting
                    .0
                    .values()
                    .map(|started| started + hold)
                    .filter(|until| *until > now)
                    .max();
                (until, acting.1)
            };
            if let Some(until) = held_until {
                Self::changed_within(notified, until - now).await;
                continue;
            }
            let quiet_until = ended + QUIET_AFTER_USER.as_millis() as u64;
            if ended > 0 && now < quiet_until {
                Self::changed_within(notified, quiet_until - now).await;
                continue;
            }
            if now < next {
                Self::changed_within(notified, next - now).await;
                continue;
            }
            if *self.running.lock().unwrap() >= self.at_once {
                notified.await;
                continue;
            }
            // The page that waited longest goes first once it waited too
            // long; else the one with the latest activity.
            let turn = {
                let mut waiting = self.waiting.lock().unwrap();
                let first = waiting.first(now, self.waits_at_most.as_millis() as u64);
                first.and_then(|key| waiting.remove(key))
            };
            let Some(turn) = turn else {
                continue;
            };
            *self.running.lock().unwrap() += 1;
            // A page that stopped waiting meanwhile gives its place back at
            // once (the slot goes with the failed send).
            if turn.send(Slot(self.clone())).is_ok() {
                next = now + self.interval.as_millis() as u64;
            }
        }
    }
}

/// A page of history under way; see `Pacer::turn`.
struct Slot(Arc<Pacer>);

impl Drop for Slot {
    fn drop(&mut self) {
        {
            let mut running = self.0.running.lock().unwrap();
            *running = running.saturating_sub(1);
        }
        self.0.changed.notify_one();
    }
}

/// A room's turn to page its history or build a timeline; see
/// `Pacer::building`.
#[derive(Default)]
struct Paging {
    turn: Arc<tokio::sync::Mutex<()>>,
    /// How many pages the counts fetched of the room.
    pages: u64,
    /// Told when the room is opened (`Pacer::viewing`): a page for the
    /// counts under way gives way.
    opened: Arc<tokio::sync::Notify>,
}

/// A room the user has open; see `Pacer::viewing`.
pub(crate) struct Viewing(Arc<Pacer>, OwnedRoomId);

impl Drop for Viewing {
    fn drop(&mut self) {
        let ends = {
            let mut viewed = self.0.viewed.lock().unwrap();
            let closed = viewed.get_mut(&self.1).is_some_and(|(count, _)| {
                *count = count.saturating_sub(1);
                *count == 0
            });
            if closed {
                viewed.remove(&self.1).map(|(_, ends)| ends)
            } else {
                None
            }
        };
        if let Some(ends) = ends {
            // Its worker goes on, and the room is counted again.
            ends.notify_waiters();
            let _ = self.0.closed.send(self.1.clone());
        }
    }
}

/// Something the user does in a timeline; see `Pacer::acting`.
pub(crate) struct Acting(Arc<Pacer>, u64);

impl Drop for Acting {
    fn drop(&mut self) {
        {
            let mut acting = self.0.acting.lock().unwrap();
            acting.0.remove(&self.1);
            acting.1 = now_ms();
        }
        self.0.changed.notify_one();
    }
}

/// What a room that is behind asks of its worker, as the room's last count
/// found it.
#[derive(Clone, PartialEq, Eq)]
struct Want {
    /// Where the room was read: the history fetched for one position is
    /// bounded (`CHASE_EVENTS`, `CHASE_PAGES`), and a new one starts
    /// afresh.
    position: Position,
    target: Target,
}

/// How far a worker went for its room's position.
#[derive(Clone, Copy, Debug, Default)]
struct Budget {
    /// Pages asked for (each request, the SDK's own retries too as far as
    /// they show), and their events.
    pages: u32,
    events: usize,
    /// Failures in a row.
    failures: u32,
}

impl Budget {
    /// Whether the position may not be paged back any further.
    fn spent(&self) -> bool {
        self.pages >= CHASE_PAGES || self.events >= CHASE_EVENTS
    }
}

/// A room's worker: what the room's counts ask of it, and its task.
struct Worker {
    /// Tells the worker apart from one started after it for the room
    /// (tests).
    #[cfg_attr(not(test), allow(dead_code))]
    id: u64,
    want: watch::Sender<Option<Want>>,
    /// Each count of the room, also one that asks for nothing new: what a
    /// worker waiting after a failure takes as a sign the network is back.
    counted: watch::Sender<u64>,
    task: AbortHandle,
}

/// Fetches the history of rooms that are behind: each such room has one
/// worker for as long as it is behind, which pages it back one page at a
/// time, each page when the pacer gives the room its turn. At each turn the
/// worker reads what the room's last count asks afresh; it fetches nothing
/// while the room is open, or once its position's history is used up or
/// held, and waits for the next change of the room. A room that is exact,
/// muted or gone has no worker: stopping one stops the page it fetches,
/// the SDK's request with it.
///
/// The SDK can do this by itself (automatic back-pagination), but it then
/// pages back every room without a receipt as well, and with it turned on
/// thread summaries were seen to go missing; so the backend fetches only
/// what the counts need.
struct Chases {
    /// The workers, and whether paging back stopped for good (the account
    /// stopped): no worker starts after that.
    workers: Mutex<(HashMap<OwnedRoomId, Worker>, bool)>,
    /// The last worker's number.
    started: std::sync::atomic::AtomicU64,
    /// How long a room first waits after paging back failed; tests shorten
    /// it.
    retry: Duration,
    /// A room whose history came in (or could not), to be counted again.
    ended: broadcast::Sender<OwnedRoomId>,
    /// How long one call for a page may take (ms); see `CALL_AT_MOST`.
    call_at_most: std::sync::atomic::AtomicU64,
    pacer: Arc<Pacer>,
    /// The workers. Each holds its room's event cache, and with it the
    /// account's stores: they stop with the account.
    tasks: super::Tasks,
}

impl Default for Chases {
    fn default() -> Self {
        let ended = broadcast::channel(64).0;
        Self {
            workers: Mutex::default(),
            started: std::sync::atomic::AtomicU64::new(0),
            retry: RETRY_AFTER,
            call_at_most: std::sync::atomic::AtomicU64::new(CALL_AT_MOST.as_millis() as u64),
            pacer: Arc::new(Pacer::new(PAGE_EVERY, ended.clone())),
            ended,
            tasks: super::Tasks::default(),
        }
    }
}

/// What a worker works with.
struct WorkerCtx {
    room_id: OwnedRoomId,
    cache: RoomEventCache,
    counted: watch::Receiver<u64>,
    pacer: Arc<Pacer>,
    ended: broadcast::Sender<OwnedRoomId>,
    retry: Duration,
    call_at_most: Duration,
}

impl Chases {
    /// Hands the room's worker what the room's count asks of it now,
    /// starting the worker if the room has none, unless `gone` says the room
    /// is gone (asked under the same lock `stop` takes, so that a room
    /// forgotten meanwhile gets no worker after its `stop`), or paging back
    /// stopped for good.
    fn want_unless(
        &self,
        room_id: &RoomId,
        want: Want,
        cache: RoomEventCache,
        gone: impl FnOnce() -> bool,
    ) {
        let mut guard = self.workers.lock().unwrap();
        let (workers, stopped) = &mut *guard;
        if *stopped || gone() {
            return;
        }
        if let Some(worker) = workers.get(room_id) {
            worker.want.send_if_modified(|current| {
                let changed = current.as_ref() != Some(&want);
                if changed {
                    *current = Some(want);
                }
                changed
            });
            worker.counted.send_modify(|count| *count += 1);
            return;
        }
        let id = self
            .started
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (sender, wanted) = watch::channel(Some(want));
        let (counted, counted_rx) = watch::channel(0);
        let ctx = WorkerCtx {
            room_id: room_id.to_owned(),
            cache,
            counted: counted_rx,
            pacer: self.pacer.clone(),
            ended: self.ended.clone(),
            retry: self.retry,
            call_at_most: Duration::from_millis(
                self.call_at_most.load(std::sync::atomic::Ordering::Relaxed),
            ),
        };
        let task = spawn(work(ctx, wanted));
        workers.insert(
            room_id.to_owned(),
            Worker {
                id,
                want: sender,
                counted,
                task: task.abort_handle(),
            },
        );
        self.tasks.keep(task);
    }

    /// Stops the room's worker, and the page it fetches: the room is exact,
    /// muted or gone.
    fn stop(&self, room_id: &RoomId) {
        if let Some(worker) = self.workers.lock().unwrap().0.remove(room_id) {
            worker.task.abort();
        }
    }

    /// Stops paging back for good: the account stopped.
    fn stop_all(&self) {
        let workers = {
            let mut guard = self.workers.lock().unwrap();
            guard.1 = true;
            std::mem::take(&mut guard.0)
        };
        self.tasks.stop();
        self.pacer.stop();
        for (_, worker) in workers {
            worker.task.abort();
        }
    }

    /// Tests: the rooms with a worker, and each worker's number.
    #[cfg(test)]
    fn workers(&self) -> Vec<(OwnedRoomId, u64)> {
        self.workers
            .lock()
            .unwrap()
            .0
            .iter()
            .map(|(room_id, worker)| (room_id.clone(), worker.id))
            .collect()
    }
}

/// A room's worker; see `Chases`. Ends when the room no longer has it
/// (`wanted` closes), unless it is aborted first.
async fn work(ctx: WorkerCtx, mut wanted: watch::Receiver<Option<Want>>) {
    let WorkerCtx {
        room_id,
        cache,
        mut counted,
        pacer,
        ended,
        retry,
        call_at_most,
    } = ctx;
    let mut position: Option<Position> = None;
    let mut budget = Budget::default();
    loop {
        let Some(want) = wanted.borrow_and_update().clone() else {
            return;
        };
        if position.as_ref() != Some(&want.position) {
            position = Some(want.position.clone());
            budget = Budget::default();
        }
        // Open: its timeline pages back itself. Until it is closed, or the
        // room changes.
        if let Some(ends) = pacer.view_ends(&room_id) {
            let closed = ends.notified();
            futures_util::pin_mut!(closed);
            closed.as_mut().enable();
            if pacer.viewed(&room_id) {
                let changed = wanted.changed();
                futures_util::pin_mut!(changed);
                if let futures_util::future::Either::Right((Err(_), _)) =
                    futures_util::future::select(closed, changed).await
                {
                    return;
                }
            }
            continue;
        }
        let reached = want.target.reached(&cache).await;
        if reached || budget.spent() {
            if reached {
                // The count that follows makes the room exact.
                let _ = ended.send(room_id.clone());
            }
            if wanted.changed().await.is_err() {
                return;
            }
            continue;
        }
        // The page waits its turn: after the room list, behind what the
        // user does, a few at a time, the rooms with the latest activity
        // first. A change of the room meanwhile is looked at first.
        let slot = {
            let turn = pacer.turn(&room_id, want.target.priority);
            let changed = wanted.changed();
            futures_util::pin_mut!(turn, changed);
            match futures_util::future::select(turn, changed).await {
                futures_util::future::Either::Left((slot, _)) => slot,
                futures_util::future::Either::Right((Err(_), _)) => return,
                futures_util::future::Either::Right((Ok(()), _)) => continue,
            }
        };
        let Some(slot) = slot else {
            continue;
        };
        if wanted.has_changed().unwrap_or(true) || pacer.viewed(&room_id) {
            continue;
        }
        // No timeline of the room is built while the page is under way.
        let (paging, opened) = pacer.paging_turn(&room_id).await;
        let opening = opened.notified();
        futures_util::pin_mut!(opening);
        opening.as_mut().enable();
        if pacer.viewed(&room_id) {
            continue;
        }
        // The call counts before it can reach the homeserver. The SDK
        // fetches the page again by itself when a sync replaced the place
        // it was to go; each try that shows counts too.
        let pages_before = budget.pages;
        budget.pages += 1;
        let mut retries = 0u32;
        let page = {
            let before = budget;
            let fetch = page_back(&cache, || {
                retries += 1;
                let now = Budget {
                    pages: before.pages.saturating_add(retries),
                    ..before
                };
                !now.spent()
            })
            .map(Fetched::Page);
            let late = sleep(call_at_most).map(|_| Fetched::Late);
            let useless =
                useless(wanted.clone(), want.position.clone(), &cache).map(|_| Fetched::Useless);
            tokio::select! {
                fetched = fetch => fetched,
                fetched = late => fetched,
                fetched = useless => fetched,
                // The room opened: its timeline waits for no page of the
                // counts.
                () = opening.as_mut() => Fetched::Opened,
            }
        };
        budget.pages = budget.pages.saturating_add(retries);
        // A page the SDK accepted is taken in whole even when its call was
        // given up: the turn goes back only once it is, so that no timeline
        // is built before it and then takes it in.
        pagination_ended(&cache).await;
        // The place for a page under way goes back now: not held through a
        // wait after a failure.
        drop(paging);
        drop(slot);
        match page {
            // Read elsewhere meanwhile, up to what is held, or opened: the
            // page, and the SDK's request with it, is dropped; the room's
            // new position is looked at.
            Fetched::Useless | Fetched::Opened => {
                budget.pages = pages_before;
            }
            // The network: the slot goes to other rooms, and the page is
            // asked for again after a while, without using up what the
            // position may fetch.
            Fetched::Late => {
                tracing::debug!(room = %room_id, "a page of history took too long");
                budget.pages = pages_before;
                budget.failures += 1;
                let _ = ended.send(room_id.clone());
                if !wait_after_failure(&mut wanted, &mut counted, &position, retry, budget.failures)
                    .await
                {
                    return;
                }
            }
            // Retried until the position's pages were used up.
            Fetched::Page(None) => {}
            Fetched::Page(Some(Ok(outcome))) => {
                budget.failures = 0;
                budget.events += outcome.events.len();
                // The count climbs page by page; a room whose whole history
                // is held is counted from its start (a receipt not in its
                // history reads nothing of it).
                if !outcome.events.is_empty() || outcome.reached_start {
                    let _ = ended.send(room_id.clone());
                }
                if outcome.reached_start && wanted.changed().await.is_err() {
                    return;
                }
            }
            Fetched::Page(Some(Err(error))) => {
                tracing::debug!(%error, "could not fetch the history the unread counts need");
                budget.failures += 1;
                // The room shows the homeserver's counts meanwhile.
                let _ = ended.send(room_id.clone());
                if !wait_after_failure(&mut wanted, &mut counted, &position, retry, budget.failures)
                    .await
                {
                    return;
                }
            }
        }
    }
}

/// How a call for a page of history ended.
enum Fetched<T> {
    Page(T),
    /// It took longer than `CALL_AT_MOST`.
    Late,
    /// The room's count asks for another position, whose history is held
    /// already (`useless`).
    Useless,
    /// The room was opened (`Pacer::viewing`).
    Opened,
}

/// Waits until no page of the room's history is under way.
async fn pagination_ended(cache: &RoomEventCache) {
    let mut status = cache.pagination().status();
    while matches!(status.get(), PaginationStatus::Paginating) {
        if status.next().await.is_none() {
            return;
        }
    }
}

/// Ends once the room's count asks for another position whose target is
/// held already, so that the page in flight is of no use (the room was read
/// up to what is held, here or elsewhere), or once the room no longer has
/// its worker.
async fn useless(
    mut wanted: watch::Receiver<Option<Want>>,
    position: Position,
    cache: &RoomEventCache,
) {
    loop {
        if wanted.changed().await.is_err() {
            return;
        }
        let now = wanted.borrow_and_update().clone();
        let Some(now) = now else {
            return;
        };
        if now.position != position && now.target.reached(cache).await {
            return;
        }
    }
}

/// Waits after a page that failed, or took too long: not over and over
/// while the network is gone. Until the wait for this many failures in a
/// row ends, until the room's count asks for another position (which starts
/// afresh), or, once the first `retry` has passed, until the room is counted
/// again at all (`counted`), what it asks changed or not: a sync brought it
/// something, so the network is back. `false`: the room no longer has its
/// worker.
async fn wait_after_failure(
    wanted: &mut watch::Receiver<Option<Want>>,
    counted: &mut watch::Receiver<u64>,
    position: &Option<Position>,
    retry: Duration,
    failures: u32,
) -> bool {
    let wait = sleep(backoff(retry, failures));
    let soon = sleep(retry);
    futures_util::pin_mut!(wait, soon);
    let mut soon_over = false;
    counted.mark_unchanged();
    loop {
        let changed = {
            let changed = futures_util::future::select(
                Box::pin(wanted.changed()),
                Box::pin(async {
                    // A count that changed nothing: a change once the first
                    // wait is over. A worker no longer counted for waits on.
                    if counted.changed().await.is_err() {
                        futures_util::future::pending::<()>().await;
                    }
                }),
            )
            .map(|either| match either {
                futures_util::future::Either::Left((changed, _)) => changed,
                futures_util::future::Either::Right(_) => Ok(()),
            });
            futures_util::pin_mut!(changed);
            if soon_over {
                match futures_util::future::select(wait.as_mut(), changed).await {
                    futures_util::future::Either::Left(_) => return true,
                    futures_util::future::Either::Right((changed, _)) => changed,
                }
            } else {
                match futures_util::future::select(
                    wait.as_mut(),
                    futures_util::future::select(changed, soon.as_mut()),
                )
                .await
                {
                    futures_util::future::Either::Left(_) => return true,
                    futures_util::future::Either::Right((
                        futures_util::future::Either::Left((changed, _)),
                        _,
                    )) => changed,
                    futures_util::future::Either::Right((
                        futures_util::future::Either::Right(_),
                        _,
                    )) => {
                        soon_over = true;
                        continue;
                    }
                }
            }
        };
        if changed.is_err() {
            return false;
        }
        let moved = wanted
            .borrow()
            .as_ref()
            .is_none_or(|now| Some(&now.position) != position.as_ref());
        if moved || soon_over {
            return true;
        }
    }
}

/// How long to wait before the next try after this many failures in a row.
fn backoff(first: Duration, failures: u32) -> Duration {
    let doubled = first.saturating_mul(1 << failures.saturating_sub(1).min(16));
    doubled.min(first.saturating_mul(60))
}

/// Fetches one page of the room's history. `retried` is called for each
/// further request the SDK makes for it by itself (seen as the pagination
/// starting again); when it says no, the page is given up (`None`).
async fn page_back(
    cache: &RoomEventCache,
    mut retried: impl FnMut() -> bool,
) -> Option<matrix_sdk::event_cache::Result<matrix_sdk::event_cache::BackPaginationOutcome>> {
    let pagination = cache.pagination();
    let mut status = pagination.status();
    let run = pagination.run_backwards_once(CHASE_PAGE);
    futures_util::pin_mut!(run);
    let mut tries = 0u32;
    let mut paginating = false;
    loop {
        let next = status.next();
        futures_util::pin_mut!(next);
        match futures_util::future::select(run.as_mut(), next).await {
            futures_util::future::Either::Left((outcome, _)) => return Some(outcome),
            futures_util::future::Either::Right((Some(PaginationStatus::Paginating), _)) => {
                if !paginating {
                    paginating = true;
                    tries += 1;
                    if tries > 1 && !retried() {
                        return None;
                    }
                }
            }
            futures_util::future::Either::Right((Some(PaginationStatus::Idle { .. }), _)) => {
                paginating = false;
            }
            futures_util::future::Either::Right((None, _)) => return Some(run.await),
        }
    }
}

/// Each room's unread state, for every consumer; see the module's
/// documentation.
pub(crate) struct Book {
    /// What events were found to be by the rules, and the account's names.
    pub matcher: Matcher,
    ledgers: Mutex<HashMap<OwnedRoomId, Arc<tokio::sync::Mutex<Ledger>>>>,
    published: Mutex<HashMap<OwnedRoomId, Counting>>,
    /// A room whose published state changed.
    changed: broadcast::Sender<OwnedRoomId>,
    chases: Chases,
    /// The rules the account counts by, as they change, once the driver
    /// runs: a count by other (older) rules is handed back, but it neither
    /// changes the room's ledger nor is published.
    rules: Mutex<Option<watch::Receiver<Arc<Rules>>>>,
    /// Rooms forgotten while a count held or waited for their ledger: that
    /// ledger stays the room's only one, and is emptied under its lock.
    forgotten: Mutex<HashSet<OwnedRoomId>>,
    /// Tests: holds the next count before its look.
    #[cfg(test)]
    pub hold: Mutex<Option<Arc<Hold>>>,
    /// Tests: every count published, in order.
    #[cfg(test)]
    pub publications: Mutex<Vec<Counts>>,
    /// Tests: the next count panics.
    #[cfg(test)]
    pub panic_once: std::sync::atomic::AtomicBool,
    /// Tests: the room is forgotten once the next count has made every
    /// check before it publishes.
    #[cfg(test)]
    pub forget_before_publishing: std::sync::atomic::AtomicBool,
    /// Tests: how many times counts read the receipts from the store.
    #[cfg(test)]
    pub receipt_reads: std::sync::atomic::AtomicU32,
}

/// Tests: where a held count waits, and what lets it go on.
#[cfg(test)]
#[derive(Default)]
pub struct Hold {
    pub reached: tokio::sync::Notify,
    pub go: tokio::sync::Notify,
    /// How many more looks it holds after the next one.
    pub more: std::sync::atomic::AtomicU32,
}

impl Default for Book {
    fn default() -> Self {
        Self {
            matcher: Matcher::default(),
            ledgers: Mutex::default(),
            published: Mutex::default(),
            // At the start of a large account every room is counted at
            // once; a consumer that falls behind starts over.
            changed: broadcast::channel(1024).0,
            chases: Chases::default(),
            rules: Mutex::default(),
            forgotten: Mutex::default(),
            #[cfg(test)]
            hold: Mutex::default(),
            #[cfg(test)]
            publications: Mutex::default(),
            #[cfg(test)]
            panic_once: std::sync::atomic::AtomicBool::new(false),
            #[cfg(test)]
            forget_before_publishing: std::sync::atomic::AtomicBool::new(false),
            #[cfg(test)]
            receipt_reads: std::sync::atomic::AtomicU32::new(0),
        }
    }
}

impl Book {
    /// Stops paging back for the counts, now and for good: the account
    /// stopped (logout, shutdown). A worker waiting for its turn would
    /// otherwise hold its room's event cache, and with it the client; one
    /// fetching a page stops the SDK's request with it.
    pub(crate) fn stop(&self) {
        self.chases.stop_all();
    }

    /// Tests: the workers paging back that are kept.
    #[cfg(test)]
    pub(crate) fn chases_watched(&self) -> Vec<tokio::task::AbortHandle> {
        self.chases.tasks.watched()
    }

    /// What lets history be fetched for the counts.
    pub fn pacer(&self) -> &Arc<Pacer> {
        &self.chases.pacer
    }

    /// The room's state for a list: as last published, or, before the room
    /// was counted, what the SDK counts from the events the sync gave (the
    /// first count finds as much). Never counts, so a list waits for
    /// nothing; the count that follows refines it.
    pub async fn shown(&self, room: &Room, rules: &Arc<Rules>) -> Counting {
        if let Some(counting) = self.published(room.room_id()) {
            return counting;
        }
        // Both counts as of the same syncs, applied whole (see `Book::count`):
        // none is taken in while they are read.
        let applied = room.client().hold_applied_sync().await;
        // A count that held the syncs back while this waited published
        // what it found before a newer sync was taken in: shown before it,
        // the newer one would be followed by the older one.
        if let Some(counting) = self.published(room.room_id()) {
            return counting;
        }
        let server = server_counts(room);
        let counts = sdk_counts(room);
        drop(applied);
        Counting {
            counts,
            kind: RoomKind {
                direct: room.is_direct().await.unwrap_or(false),
                encrypted: room.encryption_state().is_encrypted(),
            },
            entries: Arc::default(),
            behind: true,
            unknown: sdk_unknown(server, counts),
            server,
            latest_unread: counts.messages > 0,
            rules: rules.clone(),
        }
    }

    fn ledger(&self, room_id: &RoomId) -> Arc<tokio::sync::Mutex<Ledger>> {
        self.ledgers
            .lock()
            .unwrap()
            .entry(room_id.to_owned())
            .or_default()
            .clone()
    }

    /// Rooms whose published state changed.
    pub fn changes(&self) -> broadcast::Receiver<OwnedRoomId> {
        self.changed.subscribe()
    }

    /// Rooms whose history was fetched, to be counted again.
    pub fn caught_up(&self) -> broadcast::Receiver<OwnedRoomId> {
        self.chases.ended.subscribe()
    }

    /// The room's state as last published.
    pub fn published(&self, room_id: &RoomId) -> Option<Counting> {
        self.published.lock().unwrap().get(room_id).cloned()
    }

    #[cfg(test)]
    async fn hold_here(&self) {
        let hold = {
            let mut slot = self.hold.lock().unwrap();
            let more = slot.as_ref().is_some_and(|hold| {
                hold.more
                    .try_update(
                        std::sync::atomic::Ordering::SeqCst,
                        std::sync::atomic::Ordering::SeqCst,
                        |more| more.checked_sub(1),
                    )
                    .is_ok()
            });
            if more { slot.clone() } else { slot.take() }
        };
        if let Some(hold) = hold {
            hold.reached.notify_one();
            hold.go.notified().await;
        }
    }

    /// The room's state: as last published, or counted now when it was not
    /// counted yet, or counted by other rules.
    ///
    /// Until the room list has been shown, nothing is counted: what is in
    /// memory is given (`Book::shown`), as the room list has it.
    pub async fn get(&self, room: &Room, rules: &Arc<Rules>) -> Counting {
        match self.published(room.room_id()) {
            Some(counting) if Arc::ptr_eq(&counting.rules, rules) => counting,
            _ if !self.pacer().counting() => self.shown(room, rules).await,
            _ => self.count(room, rules).await,
        }
    }

    /// Forgets a room that is gone.
    pub fn forget(&self, room_id: &RoomId) {
        {
            let mut ledgers = self.ledgers.lock().unwrap();
            match ledgers.get(room_id) {
                // A count holds the ledger or waits for it: a second one
                // made now would let two counts run at once.
                Some(ledger) if Arc::strong_count(ledger) > 1 => {
                    self.forgotten.lock().unwrap().insert(room_id.to_owned());
                }
                _ => {
                    ledgers.remove(room_id);
                }
            }
        }
        // After the mark: a count that has not seen it starts no worker
        // after this (`Chases::want_unless`).
        self.chases.stop(room_id);
        self.published.lock().unwrap().remove(room_id);
    }

    /// Follows the rules the account counts by.
    fn follow_rules(&self, rules: watch::Receiver<Arc<Rules>>) {
        *self.rules.lock().unwrap() = Some(rules);
    }

    /// Whether the account counts by other rules than these now.
    fn outdated(&self, rules: &Arc<Rules>) -> bool {
        self.rules
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|now| !Arc::ptr_eq(&now.borrow(), rules))
    }

    /// Counts the room and publishes what it found.
    pub async fn count(&self, room: &Room, rules: &Arc<Rules>) -> Counting {
        tracing::trace!(target: "dirac::cost", "room counted");
        if self.outdated(rules) {
            // By rules that have changed: worked out on the side, with
            // nothing kept, published or fetched.
            let mut aside = Ledger::default();
            return self.count_into(room, rules, &mut aside).await.0;
        }
        let ledger = self.ledger(room.room_id());
        let mut ledger = ledger.lock().await;
        if self.forgotten.lock().unwrap().remove(room.room_id()) {
            *ledger = Ledger::default();
        }
        #[cfg(test)]
        if self
            .panic_once
            .swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            panic!("a count failed");
        }
        // Everything the count reads, and its publication, as of the same
        // syncs, each applied whole: no sync is taken in until it is
        // published. The SDK takes a sync's room infos and receipts in before
        // its event cache takes the events, and a count in between would find
        // the room read while its new messages are on their way. The ledger's
        // lock is taken first: a count never waits for it while it holds
        // the syncs back.
        let applied = room.client().hold_applied_sync().await;
        if !applied.state.settled() {
            // A sync whose events the event cache missed in part: the room
            // infos are ahead of the events until the SDK gives them to it
            // again. Worked out on the side; what was published stays.
            let mut aside = Ledger::default();
            let (counting, _) = self.count_into(room, rules, &mut aside).await;
            return self.published(room.room_id()).unwrap_or(counting);
        }
        let (counting, chase) = self.count_into(room, rules, &mut ledger).await;
        if self.forgotten.lock().unwrap().remove(room.room_id()) {
            // Gone while it was counted.
            *ledger = Ledger::default();
            return counting;
        }
        if self.outdated(rules) {
            // Counted by rules that have since changed.
            return counting;
        }
        if room.state() != RoomState::Joined {
            // Left meanwhile, after a count that waited for the ledger as
            // well had seen it forgotten.
            *ledger = Ledger::default();
            self.published.lock().unwrap().remove(room.room_id());
            self.chases.stop(room.room_id());
            return counting;
        }
        match chase {
            Chase::Want(want, cache) => {
                self.chases.want_unless(room.room_id(), want, cache, || {
                    self.forgotten.lock().unwrap().contains(room.room_id())
                });
            }
            Chase::Stop => self.chases.stop(room.room_id()),
            Chase::Keep => {}
        }
        #[cfg(test)]
        if self
            .forget_before_publishing
            .swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            self.forget(room.room_id());
        }
        let changed = {
            let mut published = self.published.lock().unwrap();
            // Forgotten since the check above: `forget` marks the room before
            // it clears what was published under this lock, so a count that
            // finds no mark here publishes before that clearing.
            if self.forgotten.lock().unwrap().remove(room.room_id()) {
                drop(published);
                *ledger = Ledger::default();
                return counting;
            }
            #[cfg(test)]
            self.publications.lock().unwrap().push(counting.counts);
            let before = published.insert(room.room_id().to_owned(), counting.clone());
            before.is_none_or(|before| {
                before.counts != counting.counts
                    || before.unknown != counting.unknown
                    || before.kind != counting.kind
                    || before.server != counting.server
                    || before.entries != counting.entries
                    || before.latest_unread != counting.latest_unread
                    || before.behind != counting.behind
            })
        };
        if changed {
            let _ = self.changed.send(room.room_id().to_owned());
        }
        drop(applied);
        counting
    }

    /// Counts the room into its ledger, and gives what its worker is to do
    /// (`Book::count` hands it over once it is sure to publish).
    async fn count_into(
        &self,
        room: &Room,
        rules: &Arc<Rules>,
        ledger: &mut Ledger,
    ) -> (Counting, Chase) {
        let kind = RoomKind {
            direct: room.is_direct().await.unwrap_or(false),
            encrypted: room.encryption_state().is_encrypted(),
        };
        let server = server_counts(room);
        let Some((cache, _handles)) = crate::util::room_event_cache(room).await else {
            // Nothing to count from: what the SDK counts, and the
            // homeserver's counts it does not account for.
            let counts = sdk_counts(room);
            let counting = Counting {
                counts,
                kind,
                entries: Arc::default(),
                behind: true,
                unknown: sdk_unknown(server, counts),
                server,
                latest_unread: counts.messages > 0,
                rules: rules.clone(),
            };
            return (counting, Chase::Keep);
        };
        let room_id = room.room_id();
        let name = self.matcher.name(room).await;
        let power = self.matcher.power(room).await;
        let basis = Basis {
            rules: rules.clone(),
            name: name.clone(),
            power: power.clone(),
            kind,
        };
        if !ledger.basis.as_ref().is_some_and(|b| b.same(&basis)) {
            // Counted by other rules: nothing of it holds.
            *ledger = Ledger {
                basis: Some(basis),
                ..Ledger::default()
            };
        }
        let me = Me {
            user_id: room.own_user_id(),
            display_name: name.as_deref(),
        };
        let muted = rules.room(room_id.as_str()).is_some_and(|rule| rule.muted);
        let tally = Tally::new(rules, kind, me, room_id, &self.matcher, muted, power);
        let known: HashSet<OwnedEventId> = ledger.entries.keys().cloned().collect();
        let user = room.own_user_id();
        // The threads the ledger keeps replies of.
        let kept_roots: HashSet<OwnedEventId> = ledger
            .entries
            .values()
            .filter_map(|entry| entry.root.clone())
            .collect();
        // The receipts the look goes by, read once: the count goes by one
        // sync applied whole, and is done again when another one is taken
        // in meanwhile (`Book::count`), so they cannot move under it. The
        // times of their events come from the last count where it knew
        // them.
        let fully_read = fully_read(room).await;
        let before = ledger.reads.take().unwrap_or_default();
        #[cfg(test)]
        self.receipt_reads
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let reads = whole_reads(room, &cache, &ledger.read_at, &before).await;
        #[cfg(test)]
        self.hold_here().await;
        let look = look(
            room,
            &cache,
            &tally,
            &event_ids(&reads),
            &known,
            ledger.exact_at.as_deref(),
            fully_read.as_deref(),
        )
        .await;
        if ledger.server_seen != Some(look.server) {
            ledger.server_seen = Some(look.server);
            ledger.read_pushes = Counts::default();
        }
        // The thread replies unread so far, with what they pushed: those a
        // read takes off are still in the homeserver's counts.
        let unread_replies: Vec<(OwnedEventId, Counts)> = ledger
            .entries
            .values()
            .filter(|entry| entry.root.is_some() && entry.edit.is_none() && !entry.encrypted)
            .map(|entry| (entry.id.clone(), entry.pushed))
            .collect();
        let roots: Vec<OwnedEventId> = look
            .replies
            .keys()
            .chain(&kept_roots)
            .cloned()
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let thread_reads = thread_reads(room, &cache, &roots).await;
        ledger.reads = Some(reads.clone());
        let mut unthreaded = event_ids(&reads);
        unthreaded.sort();
        // Where the room was read as a whole, by time: the time of the
        // event as found while it was held, else the receipt's.
        ledger.read_at.retain(|id, _| unthreaded.contains(id));
        for read in &reads {
            if let Some(ts) = read.event_ts {
                ledger.read_at.entry(read.event_id.clone()).or_insert(ts);
            }
        }
        let room_read = reads
            .iter()
            .filter_map(|read| {
                ledger
                    .read_at
                    .get(&read.event_id)
                    .copied()
                    .or(read.receipt_ts)
            })
            .max();
        // Thread replies go by the timeline's order where it is known: after
        // the read event when the look met it, or kept since a look met it
        // for the same receipts.
        let ordered = look.read_met || ledger.ordered_for.as_ref() == Some(&unthreaded);
        ledger.ordered_for = ordered.then(|| unthreaded.clone());
        // The furthest receipt for the room as a whole, when it names a
        // thread reply: the SDK counts the room's own timeline only from
        // receipts on that timeline. Its event is held, and the history
        // after it with it.
        let on_reply = look
            .found
            .iter()
            .copied()
            .max_by_key(|&(ts, reply)| (ts, !reply))
            .and_then(|(ts, reply)| reply.then_some(ts));
        let position = Position {
            receipt: look.receipt.clone(),
            unthreaded,
        };
        let moved = ledger.position.as_ref() != Some(&position);
        if moved {
            // Read here or elsewhere: what was unread in the room's own
            // timeline is to be found again; the threads go by their own
            // receipts.
            ledger.entries.retain(|_, entry| entry.root.is_some());
            ledger.exact_at = None;
            ledger.position = Some(position);
        }
        // The room's own timeline is held back to where it was read: to a
        // receipt, a message of the account's own, or its start.
        let main_complete = on_reply.is_some() || look.stop != Stop::Held;
        // Its threads too: held back to where the room was read as a whole,
        // or to its start. A receipt for the room's own timeline only, or a
        // message of the account's own, reads no thread reply before it.
        let threads_complete = on_reply.is_some() || look.read_met || look.to_start || look.to_join;
        let complete = main_complete && threads_complete;
        // The newest event of the last exact count stands for what came
        // before it only for the receipts it was counted with.
        let after_exact = look.met_exact && !moved;
        let exact = complete || after_exact;

        // The room's own timeline after the position.
        let mut found: Vec<Counted> = Vec::new();
        let mut edits: Vec<Edit> = Vec::new();
        // The look ended at the first receipt it met, in the timeline's
        // order: everything it holds is after that, whatever its time says.
        for entry in look.main {
            match entry.tallied {
                Tallied::Counts(counts) => {
                    if let Some(id) = entry.id {
                        found.push(Counted {
                            id,
                            root: None,
                            ts: entry.ts.unwrap_or_default(),
                            counts,
                            revision: entry.revision.map(|(_, id)| id),
                            edit: None,
                            unknown_author: false,
                            encrypted: entry.encrypted,
                            pushed: entry.pushed,
                        });
                    }
                }
                Tallied::Edit(edit) => edits.push(edit),
            }
        }

        // What the ledger keeps of what the look did not meet: messages of
        // the room's own timeline while the look reached neither the receipt
        // nor the fully-read marker (they are older than everything held),
        // thread replies by their threads' receipts. Nothing a redaction the
        // look met removed.
        // An edit of a read message is kept by the message it edits, with the
        // edit as its revision: a redaction of the edit takes it back.
        let kept: Vec<Counted> = std::mem::take(&mut ledger.entries)
            .into_values()
            .filter(|entry| !look.met.contains(&entry.id))
            .filter(|entry| !look.redacted.contains(&entry.id))
            .filter(|entry| {
                entry.edit.is_none()
                    || !entry
                        .revision
                        .as_ref()
                        .is_some_and(|edit| look.redacted.contains(edit))
            })
            .filter(|entry| entry.root.is_some() || !(main_complete || look.fully_read_main))
            .collect();

        // Edits: of a message unread itself (found now or kept), nothing; of
        // a message read before, what they add (worked out from the whole
        // chain of its edits, so it replaces what an earlier edit added).
        let unread_ids: HashSet<OwnedEventId> = found
            .iter()
            .chain(kept.iter().filter(|entry| entry.edit.is_none()))
            .map(|entry| entry.id.clone())
            .collect();
        let edit_targets: HashSet<OwnedEventId> =
            edits.iter().map(|edit| edit.target.clone()).collect();
        // An edit of a message whose kept edit came from someone else cannot
        // replace it too (only the message's sender may), also when the
        // message is no longer held to tell.
        let kept_senders: HashMap<OwnedEventId, String> = kept
            .iter()
            .filter(|entry| !entry.unknown_author)
            .filter_map(|entry| {
                let (sender, _) = entry.edit.as_ref()?;
                Some((entry.id.clone(), sender.clone()))
            })
            .collect();
        let edits: Vec<Edit> = edits
            .into_iter()
            .filter(|edit| {
                kept_senders
                    .get(&edit.target)
                    .is_none_or(|sender| sender == edit.sender())
            })
            .collect();
        let mut edited = Vec::new();
        let redacted = {
            let mut redacted: Vec<&OwnedEventId> = look.redacted.iter().collect();
            redacted.sort();
            let mut hasher = DefaultHasher::new();
            redacted.hash(&mut hasher);
            hasher.finish()
        };
        if ledger.memo_redacted != redacted {
            ledger.edit_memo.clear();
            ledger.memo_redacted = redacted;
        }
        tally
            .edits_of_read(
                &cache,
                edits,
                &unread_ids,
                &mut edited,
                &mut ledger.edit_memo,
            )
            .await;
        let mut kept = kept;
        // What an earlier edit of a read message added gives way to what
        // the edits that may replace it add now; nothing, when they add
        // nothing.
        let replaced: HashSet<&OwnedEventId> = edited.iter().map(|entry| &entry.id).collect();
        kept.retain(|entry| entry.edit.is_none() || !replaced.contains(&entry.id));
        for entry in kept.iter_mut() {
            // An unread message no longer held that a newer edit changed:
            // counted again as it reads now.
            if entry.edit.is_none()
                && edit_targets.contains(&entry.id)
                && let Some(counts) = recount(&cache, &tally, &entry.id).await
            {
                entry.counts = counts;
            }
        }
        found.extend(edited);

        // Thread replies, by their threads' receipts.
        let roots: HashSet<OwnedEventId> = look
            .replies
            .keys()
            .cloned()
            .chain(kept.iter().filter_map(|entry| entry.root.clone()))
            .collect();
        // Each thread read up to its receipt and the account's own replies.
        let mut reads: HashMap<OwnedEventId, Option<u64>> = HashMap::new();
        for root in roots {
            let own_latest = look
                .replies
                .get(&root)
                .into_iter()
                .flatten()
                .filter(|reply| reply.own)
                .map(|reply| reply.ts)
                .max();
            let thread_read = thread_reads.get(&root).copied().flatten();
            reads.insert(root, own_latest.max(thread_read));
        }
        // A thread's root is the thread's first event: read with the thread,
        // by its receipt or the account's own reply, as v1.9.3 read it.
        let root_read = |entry: &Counted| {
            entry.root.is_none()
                && reads
                    .get(&entry.id)
                    .copied()
                    .flatten()
                    .is_some_and(|read| entry.ts <= read)
        };
        found.retain(|entry| !root_read(entry));
        kept.retain(|entry| !root_read(entry));
        // And by the reads of the room as a whole: by time only where the
        // order is not known. A reply newer than the newest event of the
        // last complete look, for the same receipts, is after the read
        // event too.
        let read_met = look.read_met;
        for (root, replies) in look.replies {
            let thread_read = reads.get(&root).copied().flatten();
            for reply in replies {
                let placed = read_met
                    || (ordered
                        && reply
                            .id
                            .as_ref()
                            .is_some_and(|id| known.contains(id) || (reply.fresh && after_exact)));
                let read = if placed {
                    thread_read
                } else {
                    thread_read.max(room_read)
                };
                if reply.own || read.is_some_and(|read| reply.ts <= read) {
                    continue;
                }
                if let Some(id) = reply.id {
                    found.push(Counted {
                        id,
                        root: Some(root.clone()),
                        ts: reply.ts,
                        counts: reply.counts,
                        revision: reply.revision.map(|(_, id)| id),
                        edit: None,
                        unknown_author: false,
                        encrypted: reply.encrypted,
                        pushed: reply.pushed,
                    });
                }
            }
        }
        kept.retain(|entry| match &entry.root {
            // Not met by a look that met the read event: before it.
            Some(_) if read_met => false,
            Some(root) => {
                let thread_read = reads.get(root).copied().flatten();
                let read = if ordered {
                    thread_read
                } else {
                    thread_read.max(room_read)
                };
                read.is_none_or(|read| entry.ts > read)
            }
            None => true,
        });

        // The look's findings are newer than what the ledger kept; one that
        // counts nothing takes the place of what was kept for the event. One
        // that counts nothing by the rules here but that the homeserver
        // counts stays: it is part of the homeserver's counts.
        for entry in kept.into_iter().chain(found) {
            if entry.counts == Counts::default() && entry.pushed == Counts::default() {
                ledger.entries.remove(&entry.id);
            } else {
                ledger.entries.insert(entry.id.clone(), entry);
            }
        }
        for (id, pushed) in unread_replies {
            if !ledger.entries.contains_key(&id) && !look.redacted.contains(&id) {
                ledger.read_pushes = ledger.read_pushes.plus(pushed);
            }
        }
        if exact {
            ledger.exact_at = look.newest.clone();
        }
        let counts = ledger
            .entries
            .values()
            .fold(Counts::default(), |sum, entry| sum.plus(entry.counts));
        let behind = !exact;
        // What the homeserver counted that the events do not account for,
        // as v1.9.3 worked it out (`Fallback`): until the history is there
        // (it is fetched, it waits for its turn, it failed, or it reached
        // the most one receipt may fetch), and while something unread is
        // still sealed. Its counts are taken as it sends them now (it
        // lowers them when it counted too much): which redacted message it
        // still counts (Tuwunel and Continuwuity count one until it is
        // read, Synapse does not) cannot be told, and taking one off the
        // wrong message could hide a mention.
        let unknown = room_fallback(
            look.server,
            ledger.entries.values(),
            Scopes {
                exact,
                main_covered: exact || main_complete || look.fully_read_held,
                main_given: !look.fully_read_newest,
            },
            ledger.read_pushes,
        )
        .unknown();
        let chase = if !behind || muted {
            // Nothing more to fetch for the counts.
            Chase::Stop
        } else if let Some(position) = ledger.position.clone() {
            let target = Target {
                receipt: position.receipt.clone(),
                unthreaded: position.unthreaded.clone(),
                exact_at: ledger.exact_at.clone(),
                me: user.to_owned(),
                priority: room.latest_event_timestamp().map_or(0, |ts| ts.0.into()),
            };
            Chase::Want(Want { position, target }, cache.clone())
        } else {
            Chase::Keep
        };
        let mut entries: Vec<Counted> = ledger.entries.values().cloned().collect();
        entries.sort_by(|a, b| (a.ts, &a.id).cmp(&(b.ts, &b.id)));
        let counting = Counting {
            counts,
            kind,
            entries: Arc::new(entries),
            behind,
            unknown,
            server: look.server,
            latest_unread: look.latest_unread.unwrap_or(false),
            rules: rules.clone(),
        };
        (counting, chase)
    }
}

/// What a count asks of its room's worker.
enum Chase {
    /// Page the room back towards this.
    Want(Want, RoomEventCache),
    /// Stop: the room is exact, or muted.
    Stop,
    /// Leave it as it is.
    Keep,
}

/// Where a room's own timeline and its threads stand against the events
/// held, for its unknown counts (`room_fallback`).
#[derive(Clone, Copy, Debug)]
struct Scopes {
    /// The room is held back to where it was read as a whole: every thread
    /// reply after it is held too.
    exact: bool,
    /// v1.9.3's `coversUnread`: the room's own timeline is held back to
    /// where it was read, or to its fully-read marker.
    main_covered: bool,
    /// v1.9.3 had the homeserver's unread info (`getEffectiveUnreadInfo`):
    /// the fully-read marker is not at or after the newest message.
    main_given: bool,
}

/// What v1.9.3 worked out a room's unknown counts from, out of the ledger's
/// entries (`entries`) and the homeserver's counts (`server`).
///
/// Sliding sync gives one count for the whole room, where v1.9.3's sync
/// gave the room's own timeline and each thread apart. So it stands as one
/// residual, not attributed to either: what it counted beyond every push
/// the events held account for (the room's own and every thread's), the
/// count and its highlights apart. It applies where v1.9.3 used a fallback
/// for some scope:
/// - the room's own timeline, where it is not covered or something unread
///   in it is still sealed, and the homeserver's info was had;
/// - a thread not covered: one whose replies may not all be held (a thread
///   with a reply after where the room was read as a whole may not be
///   known yet while the room is not held back to it, even when its own
///   timeline is covered by the fully-read marker), or with a reply still
///   sealed.
///
/// A count the homeserver did not give is what its push rules make of the
/// messages held, sealed ones too (what the SDK counts): Synapse gives none
/// over sliding sync. One aggregate cannot give v1.9.3's results exactly
/// over a gap: a read on one thread, or on the room's own timeline by its
/// fully-read marker only, leaves the count as given until the homeserver
/// counts again, while another scope is uncovered.
///
/// `read`: what the thread replies read since the homeserver gave its counts
/// pushed (`Ledger::read_pushes`): known too, for a count it gave.
fn room_fallback<'a>(
    server: ServerUnread,
    entries: impl IntoIterator<Item = &'a Counted>,
    scopes: Scopes,
    read: Counts,
) -> Fallback {
    let mut known = Counts::default();
    let mut pushed = Counts::default();
    let mut sealed_main = false;
    let mut sealed_thread = false;
    for entry in entries {
        if entry.edit.is_some() {
            continue;
        }
        if entry.encrypted {
            if entry.root.is_some() {
                sealed_thread = true;
            } else {
                sealed_main = true;
            }
        }
        pushed = pushed.plus(entry.pushed);
        if !entry.encrypted {
            known = known.plus(entry.pushed);
        }
    }
    if server.notifications.is_some() {
        known.notifications = known.notifications.saturating_add(read.notifications);
    }
    if server.highlights.is_some() {
        known.mentions = known.mentions.saturating_add(read.mentions);
    }
    let main = scopes.main_given && (!scopes.main_covered || sealed_main);
    let threads = !scopes.exact || sealed_thread;
    Fallback {
        main: (
            server.notifications.unwrap_or(pushed.notifications),
            server.highlights.unwrap_or(pushed.mentions),
        ),
        main_given: true,
        threads: (0, 0),
        known_main: (known.notifications, known.mentions),
        known_threads: (0, 0),
        use_fallback: main || threads,
    }
}

/// The unknown counts of a room not counted yet: the homeserver's counts
/// beyond what the SDK counts from the events it saw (by the homeserver's
/// push rules, as the homeserver counts).
fn sdk_unknown(server: ServerUnread, held: Counts) -> Unknown {
    Fallback {
        main: (
            server.notifications.unwrap_or(0),
            server.highlights.unwrap_or(0),
        ),
        main_given: true,
        known_main: (held.notifications, held.mentions),
        use_fallback: true,
        ..Fallback::default()
    }
    .unknown()
}

/// The event of the room's fully-read marker.
async fn fully_read(room: &Room) -> Option<OwnedEventId> {
    use matrix_sdk::ruma::events::fully_read::FullyReadEventContent;
    match room.account_data_static::<FullyReadEventContent>().await {
        Ok(Some(raw)) => raw.deserialize().ok().map(|event| event.content.event_id),
        _ => None,
    }
}

/// Where each of these threads was read up to, by the account's receipts.
async fn thread_reads(
    room: &Room,
    cache: &RoomEventCache,
    roots: &[OwnedEventId],
) -> HashMap<OwnedEventId, Option<u64>> {
    let user = room.own_user_id();
    let mut reads = HashMap::new();
    for root in roots {
        let read = read_up_to(room, cache, &ReceiptThread::Thread(root.clone()), user).await;
        reads.insert(root.clone(), read);
    }
    reads
}

/// What a message no longer held adds to the counts as it reads now, with
/// its latest revision.
async fn recount(cache: &RoomEventCache, tally: &Tally<'_>, id: &EventId) -> Option<Counts> {
    let (event, related) = cache
        .find_event_with_relations(id, Some(vec![RelationType::Replacement]))
        .await
        .ok()
        .flatten()?;
    let original = peek(&event)?;
    let revisions: Vec<Revision> = related
        .iter()
        .filter_map(|event| Revision::of(event, &peek(event)?).map(|(_, revision)| revision))
        .chain(Revision::bundled(&original))
        .collect();
    let revision = latest_revision(&original, &revisions);
    match tally.event(&event, &original, revision) {
        Tallied::Counts(counts) => Some(counts),
        Tallied::Edit(_) => None,
    }
}

/// What wakes the book's task.
enum Wake {
    Room(OwnedRoomId),
    /// Updates were missed, or the rules or the account's names changed.
    All,
}

/// Waits until every sync taken in so far is applied whole
/// (`Client::sync_applied`).
async fn syncs_settled(client: &Client) {
    let mut applied = client.sync_applied();
    let _ = applied.wait_for(|state| state.settled()).await;
}

/// How many rooms are counted at once.
const COUNTS_AT_ONCE: usize = 8;

/// Counts every room again whenever something that may change its unread
/// state comes in, for as long as the account runs, and publishes what it
/// finds: the one place rooms are counted from (a consumer counts a room
/// itself only when it has never been counted). `updates` is subscribed to
/// before the sync starts, so that no sync is missed.
pub(super) async fn book_task(active: Arc<Active>, updates: broadcast::Receiver<RoomUpdates>) {
    // Nothing read from the stores for the counts, no history and no room
    // readied, until the room list has been shown.
    active.book.pacer().close_for_login();
    let opener = open_when_list_shown(active.clone());
    let driver = Driver {
        client: active.client.clone(),
        book: active.book.clone(),
        user_id: active.user_id.clone(),
        rules: active.unread_rules.subscribe(),
    };
    let driving = drive(driver, updates, move |updates| {
        unread::forget_renamed(&active, updates)
    });
    futures_util::future::join(driving, opener).await;
}

/// How long after the room list is loaded the counts and history wait at
/// most for a page to say it shows the list (a page that never does, such
/// as one hidden the whole time, holds them no longer).
const LIST_SHOWN_AT_MOST: Duration = Duration::from_secs(60);

/// Opens the counts, the history and the readying of rooms once a page
/// shows the room list, and no sync is being taken in. Before that, a room
/// list shows what is in memory: the published counts, or the SDK's.
async fn open_when_list_shown(active: Arc<Active>) {
    use matrix_sdk_ui::room_list_service::RoomListLoadingState;
    let mut loading = active.room_list.loading_state();
    let bound = async {
        while !matches!(loading.get(), RoomListLoadingState::Loaded { .. }) {
            if loading.next().await.is_none() {
                return;
            }
        }
        sleep(LIST_SHOWN_AT_MOST).await;
    };
    open_when_shown(active.book.pacer().clone(), &active.client, bound).await;
}

/// `open_when_list_shown`, with what bounds the wait for the page.
pub(super) async fn open_when_shown(
    pacer: Arc<Pacer>,
    client: &Client,
    bound: impl std::future::Future<Output = ()>,
) {
    let mut shown = pacer.shown.subscribe();
    let said = async {
        let _ = shown.wait_for(|shown| *shown).await;
    };
    futures_util::pin_mut!(said, bound);
    futures_util::future::select(said, bound).await;
    syncs_settled(client).await;
    pacer.settle();
    pacer.set_open(true);
}

/// What `drive` counts with.
pub(super) struct Driver {
    pub client: Client,
    pub book: Arc<Book>,
    pub user_id: OwnedUserId,
    pub rules: watch::Receiver<Arc<Rules>>,
}

/// `book_task`'s loop; `on_sync` sees each sync first.
pub(super) async fn drive(
    driver: Driver,
    updates: broadcast::Receiver<RoomUpdates>,
    on_sync: impl Fn(&RoomUpdates) + SendOutsideWasm + SyncOutsideWasm + 'static,
) {
    let Driver {
        client,
        book,
        user_id,
        rules: rules_rx,
    } = driver;
    // The syncs: the rooms whose events, state, account data, own receipts
    // (threaded ones too, which change nothing else the SDK reports) or
    // homeserver counts changed. The SDK takes in a sync before it sends it
    // here, so a count started now sees it.
    let syncing = Arc::new((client.clone(), book.clone(), user_id.clone(), on_sync));
    let synced = stream::unfold(
        (updates, HashMap::<OwnedRoomId, ServerUnread>::new()),
        move |(mut rx, mut server)| {
            let syncing = syncing.clone();
            async move {
                let (client, book, user_id, on_sync) = &*syncing;
                let wakes = match rx.recv().await {
                    Ok(updates) => {
                        on_sync(&updates);
                        let mut wakes = Vec::new();
                        for (room_id, update) in &updates.joined {
                            // The counts the room holds, not the update's: an
                            // update that only brings typing carries no counts,
                            // and the room keeps the ones it had.
                            let Some(room) = client.get_room(room_id) else {
                                continue;
                            };
                            let now = server_counts(&room);
                            let moved = server.insert(room_id.clone(), now) != Some(now);
                            if moved || unread::may_change_counts(update, user_id) {
                                wakes.push(Wake::Room(room_id.clone()));
                            }
                        }
                        for room_id in updates.left.keys() {
                            server.remove(room_id);
                            book.forget(room_id);
                        }
                        wakes
                    }
                    Err(RecvError::Lagged(_)) => {
                        // The names may have changed in what was missed.
                        book.matcher.forget_names();
                        vec![Wake::All]
                    }
                    Err(RecvError::Closed) => return None,
                };
                Some((stream::iter(wakes), (rx, server)))
            }
        },
    )
    .flatten();
    // The room's info: its receipt, its marked-unread flag, its membership.
    let notable = stream::unfold(
        client.room_info_notable_update_receiver(),
        |mut rx| async move {
            match rx.recv().await {
                Ok(update) => Some((Wake::Room(update.room_id), rx)),
                Err(RecvError::Lagged(_)) => Some((Wake::All, rx)),
                Err(RecvError::Closed) => None,
            }
        },
    );
    // Events: new ones, history fetched, events decrypted late or unloaded.
    let events = stream::unfold(
        client
            .event_cache()
            .map(|cache| cache.subscribe_to_room_generic_updates()),
        |rx| async move {
            let mut rx = rx?;
            match rx.recv().await {
                Ok(update) => Some((Wake::Room(update.room_id), Some(rx))),
                Err(RecvError::Lagged(_)) => Some((Wake::All, Some(rx))),
                Err(RecvError::Closed) => None,
            }
        },
    );
    // A room whose history fetch ended, with the history or without.
    let caught_up = stream::unfold(book.caught_up(), |mut rx| async move {
        match rx.recv().await {
            Ok(room_id) => Some((Wake::Room(room_id), rx)),
            Err(RecvError::Lagged(_)) => Some((Wake::All, rx)),
            Err(RecvError::Closed) => None,
        }
    });
    let mut changed_rx = rules_rx.clone();
    changed_rx.mark_unchanged();
    let rules = stream::unfold(changed_rx, |mut rx| async move {
        rx.changed().await.ok()?;
        Some((Wake::All, rx))
    });
    let mut renamed_rx = book.matcher.renamed();
    renamed_rx.mark_unchanged();
    let renamed = stream::unfold(renamed_rx, |mut rx| async move {
        rx.changed().await.ok()?;
        Some((Wake::All, rx))
    });
    // Every room once the room list has been shown: a room the store brought
    // back that no sync touches is counted too.
    let pacer = book.pacer().clone();
    let settled = stream::once(async move {
        pacer.opened().await;
        Wake::All
    });
    let wakes: Vec<BoxStream<Wake>> = vec![
        boxed(settled),
        boxed(synced),
        boxed(notable),
        boxed(events),
        boxed(caught_up),
        boxed(rules),
        boxed(renamed),
    ];
    let wakes = stream::select_all(wakes);
    futures_util::pin_mut!(wakes);
    book.follow_rules(rules_rx.clone());
    while let Some(first) = wakes.next().await {
        // A sync touches many rooms at once, and each of them in several
        // ways: each room is counted once for all that is waiting.
        let mut rooms = HashSet::new();
        let mut all = false;
        for wake in std::iter::once(first)
            .chain(std::iter::from_fn(|| wakes.next().now_or_never().flatten()))
        {
            match wake {
                Wake::Room(room_id) => {
                    rooms.insert(room_id);
                }
                Wake::All => all = true,
            }
        }
        // Until the room list has been shown, a list shows what is in
        // memory; every room is counted once it has been (`settled`).
        if !book.pacer().counting() {
            continue;
        }
        if all {
            rooms = client
                .rooms()
                .iter()
                .map(|room| room.room_id().to_owned())
                .collect();
        }
        let rules = rules_rx.borrow().clone();
        stream::iter(rooms)
            .for_each_concurrent(COUNTS_AT_ONCE, |room_id| {
                let (client, book, rules) = (&client, &book, &rules);
                async move {
                    match client.get_room(&room_id) {
                        Some(room) if room.state() == RoomState::Joined => {
                            // A count that fails ends only itself: the room
                            // starts over at its next one, the others go on.
                            let count = std::panic::AssertUnwindSafe(book.count(&room, rules));
                            if count.catch_unwind().await.is_err() {
                                tracing::error!(room_id = %room_id, "counting the room failed");
                                book.forget(&room_id);
                            }
                        }
                        // Left, or never joined: nothing is unread.
                        _ => book.forget(&room_id),
                    }
                }
            })
            .await;
    }
}

/// What a count shows after the room's rules: what the events give, and on
/// top of that what is unknown, as v1.9.3 added it (`with_unknown`).
pub(crate) fn shown(
    rules: &Rules,
    room_id: &str,
    counting: &Counting,
    marked_unread: bool,
) -> unread::Shown {
    let shown = unread::apply(
        rules,
        room_id,
        counting.kind,
        counting.counts,
        marked_unread,
    );
    with_unknown(
        shown,
        counting.unknown,
        level_of(rules, room_id, counting.kind),
        counting.kind.direct,
        specials_shown(rules, room_id),
    )
}

/// The unread state of a room as the protocol carries it, from a count.
pub(crate) fn as_unread(rules: &Rules, room: &Room, counting: &Counting) -> Unread {
    let marked_unread = room.is_marked_unread();
    let shown = shown(rules, room.room_id().as_str(), counting, marked_unread);
    // Which messages count, how they read, and how the room's rules show
    // them (a change of the room's level turns a row into a highlight): what
    // the list of them shows.
    let mut hasher = std::hash::DefaultHasher::new();
    for counted in counting.entries.iter() {
        let row = unread::apply(
            rules,
            room.room_id().as_str(),
            counting.kind,
            counted.counts,
            false,
        );
        (
            &counted.id,
            &counted.revision,
            counted.counts.notifications,
            counted.counts.mentions,
            counted.encrypted,
            row.notifications,
            row.mentions,
        )
            .hash(&mut hasher);
    }
    // A message not decrypted yet is among what the homeserver counted, and
    // so in what is unknown: it counts once, there, as in v1.9.3, and on its
    // own only where the homeserver's count does not cover it.
    let sealed: u32 = counting
        .entries
        .iter()
        .filter(|counted| counted.encrypted && counted.edit.is_none())
        .map(|counted| counted.counts.messages)
        .sum();
    Unread {
        listed: hasher.finish() as u32,
        messages: counting
            .counts
            .messages
            .saturating_sub(sealed)
            .saturating_add(sealed.max(counting.unknown.total)),
        notifications: shown.notifications,
        mentions: shown.mentions,
        muted: shown.muted,
        local: shown.local,
        server: counting.server,
        marked_unread,
        // v1.9.3's dot: something counted, something unread by the rules
        // (every message is, at whatever level, and one still sealed), or
        // the newest message of the room's own timeline unread.
        dot: !shown.muted
            && (shown.notifications > 0
                || shown.mentions > 0
                || counting.counts.messages > 0
                || counting.latest_unread
                || marked_unread),
    }
}

#[cfg(test)]
mod tests;
