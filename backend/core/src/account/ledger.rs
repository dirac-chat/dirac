//! Each room's unread state, worked out in one place and published once for
//! every consumer: the room list, a room's details, the account's totals,
//! the threads of a room and the inbox.
//!
//! # What is unread
//!
//! A room's unread messages are the messages of others the device holds
//! that the account has not read, kept until they are read, redacted or the
//! room is left, also after the SDK unloads them (the room's *candidates*).
//! Whether one is read goes by where it is in the room's timeline, against
//! the account's receipts in their scopes (Matrix's threaded receipts):
//!
//! - a receipt for the room as a whole (no thread), or the account's join,
//!   reads its event and everything before it, threads too;
//! - a receipt for the room's own timeline (`main`), the fully-read marker,
//!   or a message of the account's own reads the room's own timeline up to
//!   it, thread roots included;
//! - a thread's receipt, or a reply of the account's own, reads that thread
//!   up to it, and its root (replying reads the message replied to).
//!
//! The SDK holds the newest part of each room in memory, without holes: a
//! sync that skips events unloads what came before them. Only a room that is
//! shown keeps them, with a hole between (`Hole`): what is missing there is
//! not held, like what is older than everything held. So an event held
//! is placed against every receipt held, and a candidate no longer held is
//! older than everything held: read by any receipt held in its scope, or
//! when a receipt names it. A receipt's own time places nothing.
//!
//! # What is not held
//!
//! For history the device does not hold, the homeserver's count stands in,
//! as v1.9.3 had it: the pair of counts the account's own sync gave for the
//! room, beyond the pushes of the unread messages held, never below nothing,
//! where the room's own timeline is not covered (its history may be missing)
//! or something unread in it is still sealed. Synapse's pair is always
//! nothing: there what is held counts, and the messages it lists as unread
//! after a start or an absence (`listed`), candidates like any other.
//!
//! # One result
//!
//! A room is counted under its own lock from the SDK's state as of whole
//! syncs (`Client::hold_applied_sync`), and published under one lock with
//! the checks that keep a late count out: a room left, forgotten or
//! counted by rules that have since changed publishes nothing. A count
//! taken while a sync is applied in part publishes nothing either: what was
//! published stays, and the room is counted again as soon as the SDK has
//! applied that sync whole, whether or not the next one brings it. Every
//! room is counted once the room list has loaded, and again whenever
//! something that may change it comes in; a room asked for before is counted
//! then.
//!
//! # What was shown stays
//!
//! What is not held is an estimate, and it changes as the room is unloaded,
//! paged back or filled. So a count is never shown below the one published
//! before it unless something read the room since (a receipt or the
//! fully-read marker not seen before, a message of the account's own not
//! seen before, the homeserver's list of notifications, other rules or
//! another name) or unread messages left it: each of those, read, redacted, or counting for
//! less now, takes its own part off, and nothing else does (`Counting::floor`,
//! made in `Book::count_into` by `floor_of`, and applied in `shown`).
//!
//! The floor only bridges the time until the room is counted whole again
//! (`Counting::whole`): its history held back to where it was read or to its
//! start, every unread message is counted one by one, and such a count stands
//! as it is, higher or lower.
//! And a floor never covers what is known read: once the room's own
//! timeline is held back to where it was read (a read of the newest message
//! always is), nothing that was estimated of it is held up any more,
//! whichever receipt reads it and however long that one has been known.
//!
//! Before a room is first counted, a list shows what the SDK counted from a
//! settled sync, and the last of that stays while the next sync is taken in
//! (`Book::shown`): it goes to nothing only when the SDK's counts do.
//!
//! # What the user reads here
//!
//! A read made on this device clears what it reads the moment it is made,
//! before the homeserver has it, and comes back only if that refuses it
//! (`own`).

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    hash::{DefaultHasher, Hash, Hasher},
    sync::{Arc, Mutex},
};

use dirac_protocol::rooms::{ServerUnread, Unread};
use futures_util::{FutureExt, StreamExt, stream};
use matrix_sdk::{
    Client, Room, RoomState, SendOutsideWasm, SyncOutsideWasm,
    deserialized_responses::TimelineEvent,
    event_cache::{PaginationStatus, RoomEventCache},
    ruma::{
        EventId, OwnedEventId, OwnedRoomId, OwnedUserId, RoomId, UserId,
        events::receipt::{ReceiptThread, ReceiptType},
    },
    sync::{JoinedRoomUpdate, RoomUpdates},
};
use tokio::sync::{
    broadcast::{self, error::RecvError},
    watch,
};

use super::{
    Active,
    matching::{Matcher, Me},
    placement::{Links, Lives, Placer},
    unread::{
        self, Counted, Counts, Edit, EditMemo, Peek, Revision, RoomKind, Rules, Tallied, Tally,
        Threads, Unknown, is_join, is_message, is_notice, is_replacement, latest_revision,
        level_of, peek, pushed, redaction_target, sdk_counts, specials_shown, thread_root,
        with_unknown,
    },
    walks::{self, page_config},
};
use crate::util::{BoxStream, boxed, clamp_u32, now_ms};

mod checkpoint;
mod highlights;
mod listed;
mod own;
use checkpoint::{Checkpoint, Membership, Now, Policy, Record, Seen, Stamp, Stored};
use highlights::{AttributionContext, Highlights, proven_blocked};
use listed::{Listed, Page, Rows, is_sealed};
pub(super) use own::{Effect, MarkHere, MarkToClear, ReadHere, Scope, ThreadView};
use own::{OwnMarks, OwnReads, RoomReads};

/// The account's own receipt in one slot: its kind (`m.read` or
/// `m.read.private`), its thread (`""` for none, `"main"`, or a thread's
/// root) and its event.
pub(crate) type Slot = (String, String, OwnedEventId);

/// The room's counts (notifications, highlights) as sliding sync last gave
/// them.
fn sliding_of(room: &Room) -> (u32, u32) {
    let counts = room.unread_notification_counts();
    (
        clamp_u32(counts.notification_count),
        clamp_u32(counts.highlight_count),
    )
}

/// The account's own receipts in a receipt event.
fn own_slots(json: &str, user: &str) -> Vec<Slot> {
    let Ok(event) = serde_json::from_str::<serde_json::Value>(json) else {
        return Vec::new();
    };
    if event["type"] != "m.receipt" {
        return Vec::new();
    }
    let mut slots = Vec::new();
    for (event_id, kinds) in event["content"].as_object().into_iter().flatten() {
        let Ok(event_id) = OwnedEventId::try_from(event_id.as_str()) else {
            continue;
        };
        for kind in ["m.read", "m.read.private"] {
            let Some(receipt) = kinds.get(kind).and_then(|users| users.get(user)) else {
                continue;
            };
            let thread = receipt["thread_id"].as_str().unwrap_or_default().to_owned();
            slots.push((kind.to_owned(), thread, event_id.clone()));
        }
    }
    slots
}

/// What a room's counts were made by. When any of it changes, what was
/// worked out from the edits counts for nothing any more.
#[derive(Clone)]
struct Basis {
    rules: Arc<Rules>,
    name: Option<String>,
    kind: RoomKind,
}

impl Basis {
    fn same(&self, other: &Basis) -> bool {
        Arc::ptr_eq(&self.rules, &other.rules) && self.name == other.name && self.kind == other.kind
    }
}

/// An unread message of someone else's, kept until it is read.
#[derive(Clone)]
struct Candidate {
    event: TimelineEvent,
    root: Option<OwnedEventId>,
    /// The latest edit it was seen with, for when neither is held.
    revision: Option<TimelineEvent>,
    /// Only the homeserver's list of notifications named it so far: its
    /// place among what is held is not known.
    listed: bool,
}

/// What is kept of a room between its counts.
#[derive(Default)]
pub(crate) struct Memory {
    basis: Option<Basis>,
    /// The unread messages, by event.
    candidates: HashMap<OwnedEventId, Candidate>,
    /// The edits of read messages that add something (a mention), by the
    /// message they edit: their own event decides whether they are read.
    intros: HashMap<OwnedEventId, Counted>,
    edit_memo: EditMemo,
    /// The redactions met when `edit_memo` was made: one more may take
    /// back a revision of the chain.
    memo_redacted: u64,
    /// The account's membership the room is counted in
    /// (`Membership::follow`).
    membership: Option<Seen>,
    /// Restored before the account's own display name was known, by a
    /// record made with it: the first count of this run takes the name as
    /// the one the record was made by.
    name_unconfirmed: bool,
    /// The unread messages of the room's record that no event held has
    /// decided yet: a count that keeps any of them uses the record, and is
    /// provisional.
    saved: HashSet<OwnedEventId>,
    /// The pair of counts estimated from last, with the `reads` it was first
    /// counted under: the same pair after a read is from before it.
    estimated: Option<((u32, u32), u64)>,
    /// The receipts the record was counted against, while anything of it
    /// is used (`Counting::frontier`).
    frontier: Option<Arc<BTreeSet<Slot>>>,
    /// The unread messages of the room's record, whose events were not
    /// looked up yet: they count as the record says until they are found,
    /// read, redacted, or the rules change.
    placeholders: HashMap<OwnedEventId, Counted>,
    /// What read the room as far as the counts know (`Counting::reads`):
    /// 0 before the first count of this memory.
    reads: u64,
    /// Every receipt and marker of the account's seen in the room, every
    /// event of its own met newest, and how many messages the homeserver's
    /// list of notifications said were read: one not met before is a read.
    /// Kept also when the events go, so that one loaded again is no news.
    receipts_seen: BTreeSet<Slot>,
    own_seen: HashSet<OwnedEventId>,
    server_read_seen: usize,
    /// The newest event of the account's own met, for the room's record.
    own_newest: Option<OwnedEventId>,
    /// The time of the account's last receipt met, on a homeserver that
    /// gives one count for the whole room: the same event read again takes
    /// that count back too.
    receipt_ts: u64,
    /// The last read made on this device that was taken in (`own`), and the
    /// last taking back of one (`RoomReads::refused`).
    own_applied: u64,
    own_refused: u64,
    /// What was unread before the reads still on their way to the
    /// homeserver: counted again if it refuses one.
    before_own: Option<BeforeOwn>,
    /// What the homeserver's counts still take in of what the user read here.
    uncounted: Option<Uncounted>,
    /// The last list of notifications, for the candidates only it named.
    page: Page,
    /// How many highlights its last count said the threads have, where it
    /// said so (`Walk::main_receipt`).
    in_threads: u32,
}

/// What the homeserver's counts still take in after a read made here: until
/// they move once the homeserver has it.
#[derive(Clone, Copy)]
struct Uncounted {
    /// The counts as of the read.
    sliding: (u32, u32),
    /// Everything in them was read.
    all: bool,
    /// The room's own timeline was read: the highlights left, its threads'.
    main: Option<u32>,
    /// That read a message that notifies, so the homeserver's count has to
    /// move. It need not otherwise: the receipt coming back says it took the
    /// read in.
    moves: bool,
    /// These messages were read of the threads, since `main` if that was.
    read: Counts,
}

/// What a read made on this device clears of a room's memory.
#[derive(Clone)]
struct BeforeOwn {
    candidates: HashMap<OwnedEventId, Candidate>,
    intros: HashMap<OwnedEventId, Counted>,
    placeholders: HashMap<OwnedEventId, Counted>,
    saved: HashSet<OwnedEventId>,
    uncounted: Option<Uncounted>,
    applied: u64,
}

impl Memory {
    /// The events the room's unread messages and mentions stand on: those
    /// themselves and the edits they read as.
    fn kept_ids(&self) -> impl Iterator<Item = &EventId> {
        let counted = (self.placeholders.iter().chain(&self.intros))
            .flat_map(|(id, counted)| [Some(&**id), counted.revision.as_deref()]);
        let candidates = self.candidates.iter().flat_map(|(id, candidate)| {
            let revision = candidate.revision.as_ref();
            [Some(&**id), revision.and_then(|event| event.event_id())]
        });
        counted.chain(candidates).flatten()
    }

    /// Follows the reads made on this device: keeps what they clear while
    /// one is on its way, and puts it back when one was refused. Whatever
    /// other receipts read of it is found read again.
    fn follow_own(&mut self, own: &RoomReads) {
        if own.refused > self.own_refused {
            self.own_refused = own.refused;
            if let Some(before) = self.before_own.take() {
                for (id, candidate) in before.candidates {
                    self.candidates.entry(id).or_insert(candidate);
                }
                for (id, intro) in before.intros {
                    self.intros.entry(id).or_insert(intro);
                }
                for (id, counted) in before.placeholders {
                    self.placeholders.entry(id).or_insert(counted);
                }
                self.saved.extend(before.saved);
                self.uncounted = before.uncounted;
                // The others made since are taken in anew.
                self.own_applied = before.applied;
            }
        }
        if !own.sending() {
            self.before_own = None;
        } else if self.before_own.is_none() {
            self.before_own = Some(BeforeOwn {
                candidates: self.candidates.clone(),
                intros: self.intros.clone(),
                placeholders: self.placeholders.clone(),
                saved: self.saved.clone(),
                uncounted: self.uncounted,
                applied: self.own_applied,
            });
        }
    }
}

/// What one count of a room gives.
#[derive(Clone, Debug)]
pub(crate) struct Counting {
    pub counts: Counts,
    pub kind: RoomKind,
    /// The unread messages, oldest first.
    pub entries: Arc<Vec<Counted>>,
    /// The room is not counted yet: this is nothing, or what the SDK counts
    /// (`Book::shown`).
    pub pending: bool,
    /// What the homeserver counted that the events do not account for,
    /// shown on top of `counts` after the room's rules (`as_unread`).
    pub unknown: Unknown,
    pub server: ServerUnread,
    /// v1.9.3's `roomHaveUnread`: the newest message of the room's own
    /// timeline held is unread.
    pub latest_unread: bool,
    /// The threads with something unread, whether or not it notifies: the
    /// ones Mark as Read considers, since each of them leaves the room
    /// marked.
    pub unread_threads: Arc<Vec<OwnedEventId>>,
    /// What the receipts held read of what is not held.
    pub through: Through,
    /// The rules it was counted by.
    pub rules: Arc<Rules>,
    /// Not this run's count of the room: the room's record from the run
    /// before (`Book::restore`), what the SDK counted before the room was
    /// (`Book::shown`), or nothing to go by yet. It shows, but nothing reads
    /// the room on its say, and it is never kept as the room's record.
    pub provisional: bool,
    /// Whether the user marked the room unread: a record's, as it was then,
    /// or what the user made of it here that the homeserver's word is not in
    /// for yet (`own`). Read from the room as it is now otherwise.
    pub marked_unread: Option<bool>,
    /// A record's: how many times what the device holds was looked at again
    /// while the record stands, so that a list of its messages is fetched
    /// again and checked again (`Book::still_unread`).
    pub checked: u64,
    /// The account's receipts and fully-read marker it was counted against.
    pub receipts: Arc<BTreeSet<Slot>>,
    /// While the count uses anything of the room's record: the receipts and
    /// marker the record was counted against. A receipt not among them, on
    /// an event not held, came after the record, and may read what the
    /// record has unread (`Book::evidence`).
    pub frontier: Option<Arc<BTreeSet<Slot>>>,
    /// The highest `seq` of the room's notifications told before it was
    /// counted, under the same syncs (`Book::stamp`); 0 for none, or for a
    /// state not counted in this run.
    pub told: u64,
    /// What read the room as of this count: the same number for two counts
    /// of this run when nothing read it in between, never the same for a
    /// count of this run and any other (0: a record, or no count).
    pub reads: u64,
    /// The `reads` its estimate of what is not held (`unknown`) was made
    /// under: the homeserver's counts stand for a while after a read, and may
    /// still count what it read. Only an estimate made under the
    /// count's own `reads` is a floor for the next one.
    pub estimated_at: u64,
    /// The room is counted whole: nothing in it is estimated (the history is
    /// held back to where the room was read as a whole, or to its start, and
    /// nothing unread is sealed).
    pub whole: bool,
    /// The same of the room's own timeline alone, counted one by one.
    pub main_whole: bool,
    /// What it shows at least, before the manual mark: what the count
    /// before it showed, less the part of the messages that left it, while
    /// nothing read the room in between and it is not counted whole
    /// (`floor_of`). The estimate of what is not held never takes back what
    /// was shown.
    pub floor: Option<Figures>,
    /// How many unexplained highlights were positively attributed to blocked
    /// senders via the homeserver's notification list.
    pub attributed_blocked: u32,
}

/// What a count shows, before the user's manual mark: the unread messages,
/// the notifications and the mentions, each with what is not held.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Figures {
    pub messages: u32,
    pub notifications: u32,
    pub mentions: u32,
}

impl Figures {
    fn max(self, other: Figures) -> Figures {
        Figures {
            messages: self.messages.max(other.messages),
            notifications: self.notifications.max(other.notifications),
            mentions: self.mentions.max(other.mentions),
        }
    }

    fn minus(self, other: Figures) -> Figures {
        Figures {
            messages: self.messages.saturating_sub(other.messages),
            notifications: self.notifications.saturating_sub(other.notifications),
            mentions: self.mentions.saturating_sub(other.mentions),
        }
    }

    /// Whether any of it is above `other`.
    fn above(self, other: Figures) -> bool {
        self.messages > other.messages
            || self.notifications > other.notifications
            || self.mentions > other.mentions
    }
}

/// What the receipts whose events the device holds read of everything
/// older than what it holds: all of it, the room's own timeline, these
/// threads.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Through {
    pub all: bool,
    pub main: bool,
    pub threads: Arc<HashSet<OwnedEventId>>,
}

impl Through {
    /// Whether an event no longer held, of this thread (or of the room's
    /// own timeline), is read.
    pub fn reads(&self, root: Option<&EventId>) -> bool {
        self.all
            || match root {
                Some(root) => self.threads.contains(root),
                None => self.main,
            }
    }
}

impl Hash for Through {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.all.hash(state);
        self.main.hash(state);
        let mut threads: Vec<&OwnedEventId> = self.threads.iter().collect();
        threads.sort();
        threads.hash(state);
    }
}

/// The account's receipts for a room, by scope, and its fully-read marker.
#[derive(Default)]
struct Reads {
    unthreaded: HashSet<OwnedEventId>,
    main: HashSet<OwnedEventId>,
    threads: HashMap<OwnedEventId, HashSet<OwnedEventId>>,
    fully_read: Option<OwnedEventId>,
    slots: BTreeSet<Slot>,
    /// When each receipt was made, and the newest.
    times: BTreeMap<Slot, u64>,
    latest: u64,
}

impl Reads {
    async fn load(room: &Room, roots: &HashSet<OwnedEventId>) -> Reads {
        let user = room.own_user_id();
        let mut reads = Reads {
            fully_read: fully_read(room).await,
            ..Reads::default()
        };
        let mut scopes = vec![ReceiptThread::Unthreaded, ReceiptThread::Main];
        scopes.extend(roots.iter().cloned().map(ReceiptThread::Thread));
        for thread in scopes {
            for (kind, name) in [
                (ReceiptType::Read, "m.read"),
                (ReceiptType::ReadPrivate, "m.read.private"),
            ] {
                let Ok(Some((event_id, receipt))) =
                    room.load_user_receipt(kind, &thread, user).await
                else {
                    continue;
                };
                let ts = receipt.ts.map_or(0, |ts| ts.get().into());
                reads.latest = reads.latest.max(ts);
                let scope = match &thread {
                    ReceiptThread::Unthreaded => {
                        reads.unthreaded.insert(event_id.clone());
                        String::new()
                    }
                    ReceiptThread::Main => {
                        reads.main.insert(event_id.clone());
                        "main".to_owned()
                    }
                    ReceiptThread::Thread(root) => {
                        reads
                            .threads
                            .entry(root.clone())
                            .or_default()
                            .insert(event_id.clone());
                        root.to_string()
                    }
                    _ => continue,
                };
                let slot = (name.to_owned(), scope, event_id);
                reads.times.insert(slot.clone(), ts);
                reads.slots.insert(slot);
            }
        }
        reads
    }

    /// Takes in the receipts of another view of the room: each is a point
    /// the account read up to.
    fn absorb(&mut self, other: Reads) {
        self.unthreaded.extend(other.unthreaded);
        self.main.extend(other.main);
        for (root, ids) in other.threads {
            self.threads.entry(root).or_default().extend(ids);
        }
        self.slots.extend(other.slots);
        self.times.extend(other.times);
        if self.fully_read.is_none() {
            self.fully_read = other.fully_read;
        }
    }

    /// Takes in the reads made here: each counts from the moment it is made,
    /// as a receipt at its event. Not among the slots: those are what the
    /// homeserver gave.
    fn take_own(&mut self, own: &RoomReads) {
        for read in &own.reads {
            let event = read.event.clone();
            match &read.scope {
                Scope::All => self.unthreaded.insert(event),
                Scope::Main => self.main.insert(event),
                Scope::Thread(root) => self.threads.entry(root.clone()).or_default().insert(event),
            };
        }
    }

    /// Whether a receipt or the marker names this event, in its scope.
    fn names(&self, id: &EventId, root: Option<&EventId>) -> bool {
        self.unthreaded.contains(id)
            || match root {
                Some(root) => self.threads.get(root).is_some_and(|t| t.contains(id)),
                None => self.main.contains(id) || self.fully_read.as_deref() == Some(id),
            }
    }
}

/// How many events after a pushed event the homeserver is asked for, to
/// place it against the account's receipts when the device does not hold it.
const PLACED_AFTER: u32 = 50;

/// What reads a notification: the account's receipts in its scope, its
/// fully-read marker, or a message of its own after it.
struct ReadBy<'a> {
    me: &'a str,
    reads: Reads,
    root: Option<OwnedEventId>,
    /// Whether the event's timeline is known: if not, only a receipt for
    /// the room as a whole reads it.
    scope_known: bool,
    /// The fully-read marker as the homeserver has it now.
    fresh_marker: Option<OwnedEventId>,
}

impl ReadBy<'_> {
    /// The events the receipts and the marker in the notification's scope
    /// name.
    fn targets(&self) -> HashSet<&EventId> {
        let mut targets: HashSet<&EventId> = self
            .reads
            .unthreaded
            .iter()
            .map(|id| -> &EventId { id })
            .collect();
        if !self.scope_known {
            return targets;
        }
        match &self.root {
            Some(root) => {
                if let Some(ids) = self.reads.threads.get(root) {
                    targets.extend(ids.iter().map(|id| -> &EventId { id }));
                }
            }
            None => {
                targets.extend(self.reads.main.iter().map(|id| -> &EventId { id }));
                targets.extend(self.reads.fully_read.as_deref());
                targets.extend(self.fresh_marker.as_deref());
            }
        }
        targets
    }

    /// Whether `event`, later than the notification's, reads it.
    fn later(&self, event: &TimelineEvent) -> bool {
        let Some(id) = event.event_id() else {
            return false;
        };
        if self.reads.unthreaded.contains(id) {
            return true;
        }
        let peeked = peek(event);
        if let Some(peek) = &peeked
            && peek.sender == self.me
            && is_join(peek)
        {
            return true;
        }
        if !self.scope_known {
            return false;
        }
        let root = self.root.as_deref();
        if self.reads.names(id, root)
            || (root.is_none() && self.fresh_marker.as_deref() == Some(id))
        {
            return true;
        }
        // A message of the account's own reads its timeline up to it.
        peeked.is_some_and(|peek| {
            peek.sender == self.me && !is_join(&peek) && thread_root(&peek).as_deref() == root
        })
    }
}

/// What placing a notification against the account's receipts came to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Judged {
    Read,
    Unread,
    /// The homeserver did not answer in time: ask again later.
    Unknown,
}

/// Whether the account has read this notification's event: a receipt or the
/// marker in its scope names it or a later event, or the account wrote in
/// its timeline after it. The events the device holds place it; where it
/// holds none of them, the homeserver's order of the events after it does
/// (`/context`, then page by page). Never by any time an event carries: the
/// clocks of homeservers differ. `fresh` is the room as a fetch just synced
/// it (the notification client's), whose receipts and marker count too.
pub(super) async fn notification_judged(
    room: &Room,
    event: &TimelineEvent,
    fresh: Option<&Room>,
) -> Judged {
    let Some(event_id) = event.event_id() else {
        return Judged::Unread;
    };
    let links = Links::of_event(event);
    let Some(by) = read_by(room, event_id, Some(&links), fresh, None).await else {
        return Judged::Read;
    };
    match read_in_cache(room, event_id, &by, 0).await {
        Some(true) => Judged::Read,
        Some(false) => Judged::Unread,
        None => read_on_server(room, event_id, &by).await,
    }
}

/// Whether [`notification_judged`] finds it read.
#[cfg(test)]
pub(super) async fn notification_was_read(
    room: &Room,
    event: &TimelineEvent,
    fresh: Option<&Room>,
) -> bool {
    notification_judged(room, event, fresh).await == Judged::Read
}

/// [`notification_judged`] by the events the device holds alone: a live
/// event, which the device holds. One it does not hold is taken unread.
pub(super) async fn held_notification_was_read(room: &Room, event: &TimelineEvent) -> bool {
    let Some(event_id) = event.event_id() else {
        return false;
    };
    let links = Links::of_event(event);
    notification_id_was_read(room, event_id, Some(&links), None, 0).await
}

/// [`held_notification_was_read`] by the event's ID, also once its copy has
/// left the cache: then a receipt that names it can still prove it read.
/// Looks through `stored_chunks` of the stored timeline beyond memory.
pub(super) async fn notification_id_was_read(
    room: &Room,
    event_id: &EventId,
    links: Option<&Links>,
    fresh: Option<&Room>,
    stored_chunks: usize,
) -> bool {
    let Some(by) = read_by(room, event_id, links, fresh, None).await else {
        return true;
    };
    read_in_cache(room, event_id, &by, stored_chunks)
        .await
        .unwrap_or(false)
}

/// What reads the event; None where a receipt or the marker names it, or a
/// read made here (`own`), which counts before its receipt is back.
async fn read_by<'a>(
    room: &'a Room,
    event_id: &EventId,
    links: Option<&Links>,
    fresh: Option<&Room>,
    own: Option<&RoomReads>,
) -> Option<ReadBy<'a>> {
    if own.is_some_and(|own| own.messages().any(|id| id == event_id)) {
        return None;
    }
    let fresh_marker = match fresh {
        Some(fresh) => fully_read(fresh).await,
        None => None,
    };
    if fresh_marker.as_deref() == Some(event_id) {
        return None;
    }
    let scope = match links {
        Some(links) => {
            let cache = crate::util::room_event_cache(room).await;
            notification_placement(links, cache.as_ref().map(|(cache, _)| cache)).await
        }
        None => Lives::Nowhere,
    };
    let root = match &scope {
        Lives::Thread(root) => Some(root.clone()),
        _ => None,
    };
    let roots: HashSet<OwnedEventId> = root.iter().cloned().collect();
    let mut reads = Reads::load(room, &roots).await;
    if let Some(fresh) = fresh {
        reads.absorb(Reads::load(fresh, &roots).await);
    }
    if let Some(own) = own {
        reads.take_own(own);
    }
    if reads.names(event_id, root.as_deref()) {
        return None;
    }
    Some(ReadBy {
        me: room.own_user_id().as_str(),
        reads,
        root,
        scope_known: scope != Lives::Nowhere,
        fresh_marker,
    })
}

/// Whether what the device holds after the event reads it, in memory and
/// in `stored_chunks` of the stored timeline. None where it does not hold
/// the event, or where it cannot tell: a receipt or the marker names an
/// event it does not hold, which may come after everything it holds (a
/// cache the stopped sync left behind).
async fn read_in_cache(
    room: &Room,
    event_id: &EventId,
    by: &ReadBy<'_>,
    stored_chunks: usize,
) -> Option<bool> {
    let (cache, _handles) = crate::util::room_event_cache(room).await?;
    let targets = by.targets();
    let mut held_targets: HashSet<OwnedEventId> = HashSet::new();
    let mut found = false;
    let mut read = false;
    let _ = cache
        .rfind_map_event_in_cache_by(stored_chunks, |event| {
            let id = event.event_id()?;
            if targets.contains(id) {
                held_targets.insert(id.to_owned());
            }
            if found {
                return None::<()>;
            }
            if id == event_id {
                found = true;
            } else {
                read |= by.later(event);
            }
            None
        })
        .await;
    // Only what comes after the event places it: where the device does not
    // hold it, what it holds may all be older.
    if !found {
        return None;
    }
    if read {
        return Some(true);
    }
    targets
        .iter()
        .all(|target| held_targets.contains(*target))
        .then_some(false)
}

/// How many pages of the events after a pushed event the homeserver is
/// asked for at most, and how long it may take in all.
const PLACED_PAGES: usize = 30;
const PLACED_PATIENCE: std::time::Duration = std::time::Duration::from_secs(20);

/// Whether the events the homeserver has after the event read it: the
/// events after it, page by page, up to the room's newest. Where the pages
/// run out first, its record of what it notified decides. No answer in
/// time: not known.
async fn read_on_server(room: &Room, event_id: &EventId, by: &ReadBy<'_>) -> Judged {
    let placing = async {
        // One look at the room's history at a time; none right after one the
        // homeserver did not answer.
        let Some(mut walk) = walks::Walk::try_of_history(room.own_user_id(), room.room_id()).await
        else {
            return Judged::Unknown;
        };
        let context = match room
            .event_with_context(
                event_id,
                // The members of the events alone, not the room's whole state.
                true,
                // Before and after it, about half each.
                (2 * PLACED_AFTER).into(),
                Some(page_config(&room.client())),
            )
            .await
        {
            Ok(context) => context,
            Err(error) => {
                tracing::debug!(%error, "could not place a notification against the receipts");
                return Judged::Unknown;
            }
        };
        walk.answered();
        if context.events_after.iter().any(|event| by.later(event)) {
            walk.finish();
            return Judged::Read;
        }
        let mut from = context.next_batch_token;
        for _ in 0..PLACED_PAGES {
            let Some(token) = from.take() else {
                walk.finish();
                return Judged::Unread;
            };
            let mut options = matrix_sdk::room::MessagesOptions::forward().from(token.as_str());
            options.limit = 100u32.into();
            options.request_config = Some(page_config(&room.client()));
            let page = match room.messages(options).await {
                Ok(page) => page,
                Err(error) => {
                    tracing::debug!(%error, "could not page after a notification");
                    return Judged::Unknown;
                }
            };
            walk.answered();
            if page.chunk.iter().any(|event| by.later(event)) {
                walk.finish();
                return Judged::Read;
            }
            // Leads back to itself: the newest event passed, or no way on.
            if page.end.as_ref() == Some(&token) {
                if page.chunk.is_empty() {
                    walk.finish();
                    return Judged::Unread;
                }
                break;
            }
            from = page.end;
        }
        walk.finish();
        // The homeserver's own record of what it notified says, event by
        // event, whether the account read past it.
        read_in_record(room, event_id).await
    };
    matrix_sdk::timeout::timeout(placing, PLACED_PATIENCE)
        .await
        .unwrap_or(Judged::Unknown)
}

/// How many pages of the homeserver's record of notifications are looked
/// through for one event.
const RECORD_PAGES: usize = 10;

/// Whether the homeserver's record of what it notified (`/notifications`)
/// says the account read past the event. One it does not have within
/// `RECORD_PAGES` pages, or a homeserver without a record, leaves the event
/// unread: nothing says it was read, asking again would find no more, and a
/// message is told rather than lost. The room's count says nothing here: a
/// homeserver that does not count for this sync gives zero for every room.
async fn read_in_record(room: &Room, event_id: &EventId) -> Judged {
    use matrix_sdk::ruma::api::client::push::get_notifications;
    let Some(mut walk) = walks::Walk::try_of_record(room.own_user_id()).await else {
        return Judged::Unknown;
    };
    let mut from: Option<String> = None;
    for _ in 0..RECORD_PAGES {
        let mut request = get_notifications::v3::Request::new();
        let asked = from.take();
        request.from = asked.clone();
        request.limit = Some(100u32.into());
        let sent = room
            .client()
            .send(request)
            .with_request_config(page_config(&room.client()));
        let response = match sent.await {
            Ok(response) => response,
            Err(error) => {
                tracing::debug!(%error, "could not read the homeserver's record of notifications");
                // Without a record (404) it never says more.
                let none = crate::error::refused_with(error.as_client_api_error(), &[404]);
                if !none && error.may_pass() {
                    return Judged::Unknown;
                }
                break;
            }
        };
        walk.answered();
        if let Some(found) = response.notifications.iter().find(|n| {
            n.room_id == room.room_id()
                && n.event
                    .get_field::<OwnedEventId>("event_id")
                    .ok()
                    .flatten()
                    .as_deref()
                    == Some(event_id)
        }) {
            walk.finish();
            return match found.read {
                true => Judged::Read,
                false => Judged::Unread,
            };
        }
        if response.next_token.is_none() || response.next_token == asked {
            break;
        }
        from = response.next_token;
    }
    walk.finish();
    Judged::Unread
}

/// A pending edit belongs to its original message's timeline, even though
/// receipts cover the edit according to its own place in the event order.
async fn notification_placement(links: &Links, cache: Option<&RoomEventCache>) -> Lives {
    let mut known = HashMap::new();
    let mut parent = links.parent.clone();
    while let (Some(cache), Some(id)) = (cache, parent) {
        if known.contains_key(&id) {
            break;
        }
        let Ok(Some(event)) = cache.find_event(&id).await else {
            break;
        };
        let links = Links::of_event(&event);
        parent = links.parent.clone();
        known.insert(id, links);
    }
    Placer::new(&known).place(links)
}

/// Whether a receipt for the room as a whole on `target` is known to read
/// nothing in a thread that is not read already, so that it says no more
/// than a receipt for the room's own timeline there would. Goes by the
/// events held, from `target` back: every message of someone else's in a
/// thread must be read by the thread's own receipt or by an answer of the
/// account after it, down to a receipt of the account for the room as a
/// whole (or the account's join), before which everything is read. Where
/// the events held end or miss some before that, or `target` is not held,
/// what such a receipt would read is not known: no.
pub(super) async fn room_receipt_reads_nothing_new(room: &Room, target: &EventId) -> bool {
    struct Step {
        id: OwnedEventId,
        root: Option<OwnedEventId>,
        mine: bool,
        message: bool,
        join: bool,
    }
    let Some((cache, _handles)) = crate::util::room_event_cache(room).await else {
        return false;
    };
    let Ok(gaps) = cache.inner_gaps().await else {
        return false;
    };
    // The events a gap is right before.
    let after_gap: HashSet<&OwnedEventId> = gaps
        .iter()
        .filter_map(|gap| gap.events_after.first())
        .collect();
    let me = room.own_user_id().as_str();
    // Newest first; `from` is where `target` is.
    let mut steps: Vec<Step> = Vec::new();
    let mut from = None;
    let _ = cache
        .rfind_map_event_in_memory_by(|event| {
            let id = event.event_id()?;
            if id == target {
                from = Some(steps.len());
            }
            let peeked = peek(event);
            steps.push(Step {
                id: id.to_owned(),
                root: peeked.as_ref().and_then(thread_root),
                mine: peeked.as_ref().is_some_and(|peek| peek.sender == me),
                message: peeked.as_ref().is_none_or(is_message),
                join: peeked.as_ref().is_some_and(is_join),
            });
            None::<()>
        })
        .await;
    let Some(from) = from else {
        return false;
    };
    let roots = steps.iter().filter_map(|step| step.root.clone()).collect();
    let reads = Reads::load(room, &roots).await;
    // The threads read from here back: by their own receipt, or answered.
    let mut read: HashSet<&OwnedEventId> = HashSet::new();
    for (at, step) in steps.iter().enumerate() {
        if reads.unthreaded.contains(&step.id) || (step.mine && step.join) {
            // Everything from here back is read, `target` included when it
            // is not newer than this.
            return true;
        }
        if let Some(root) = &step.root {
            if step.mine
                || reads
                    .threads
                    .get(root)
                    .is_some_and(|t| t.contains(&step.id))
            {
                read.insert(root);
            } else if at >= from && step.message && !read.contains(root) {
                return false;
            }
        }
        if at >= from && after_gap.contains(&step.id) {
            return false;
        }
    }
    false
}

/// What the device knows of an unread message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Evidence {
    Unread,
    Read,
    /// Redacted: it never shows, read or not.
    Removed,
    /// The device cannot confirm that it is unread yet.
    Uncertain,
}

/// A message the homeserver's list has as unread.
pub(crate) struct ServerRow {
    pub room: Room,
    /// As the list has it: an edit by itself.
    pub event: OwnedEventId,
    pub root: Option<OwnedEventId>,
    /// When it was sent, as its event says.
    pub sent: Option<u64>,
}

impl Evidence {
    /// Whether a message the homeserver listed unread may still be: only
    /// what reads or removes it says otherwise. A message the device cannot
    /// place yet stays as the homeserver listed it, so a row on screen never
    /// leaves for a check that could not decide.
    pub(crate) fn may_still_be_unread(self) -> bool {
        !matches!(self, Evidence::Read | Evidence::Removed)
    }
}

/// What the first pass over the events held finds.
#[derive(Default)]
struct Scan {
    /// The threads with a reply of someone else's held.
    roots: HashSet<OwnedEventId>,
    /// The threads with a reply of the account's own held.
    own_replies: HashSet<OwnedEventId>,
    /// The edits held, newest first, by the message they edit.
    revisions: HashMap<OwnedEventId, Vec<Revision>>,
    /// The latest edit event held of each message.
    revision_events: HashMap<OwnedEventId, TimelineEvent>,
    /// The events the redactions held remove.
    redacted: HashSet<OwnedEventId>,
}

async fn scan(cache: &RoomEventCache, me: &str) -> Scan {
    let mut scan = Scan::default();
    let _ = cache
        .rfind_map_event_in_memory_by(|event| {
            let peek = peek(event)?;
            if let Some(target) = redaction_target(&peek) {
                scan.redacted.insert(target);
            }
            if let Some((target, revision)) = Revision::of(event, &peek) {
                scan.revision_events
                    .entry(target.clone())
                    .or_insert_with(|| event.clone());
                scan.revisions.entry(target).or_default().push(revision);
            }
            if let Some(root) = thread_root(&peek) {
                if peek.sender == me {
                    scan.own_replies.insert(root);
                } else {
                    scan.roots.insert(root);
                }
            }
            None::<()>
        })
        .await;
    scan
}

/// An unread message the second pass found.
struct Found {
    id: OwnedEventId,
    root: Option<OwnedEventId>,
    ts: u64,
    counts: Counts,
    revision: Option<OwnedEventId>,
    encrypted: bool,
    pushed: Counts,
    event: TimelineEvent,
}

/// What the second pass over the events held finds.
#[derive(Default)]
struct Walk {
    /// Every event held, by its place, 0 the newest.
    at: HashMap<OwnedEventId, usize>,
    newest: Option<OwnedEventId>,
    found: Vec<Found>,
    edits: Vec<Edit>,
    /// What the receipts held read of what is older than everything held.
    all_read: bool,
    main_read: bool,
    /// A receipt or a message of the account's own read the room's own
    /// timeline, not only its marker: the homeserver counts nothing of it
    /// from before that, and the rest of its highlights are the threads'.
    main_receipt: bool,
    thread_read: HashSet<OwnedEventId>,
    /// How many highlights the homeserver may count of messages held that
    /// are not unread here: read by the marker or a thread's rule alone, or
    /// removed.
    not_ours: u32,
    /// The events held reach back to the room's start.
    start: bool,
    latest_unread: Option<bool>,
    /// The fully-read marker is at or after the newest message of the
    /// room's own timeline: v1.9.3 had no unread info from the homeserver
    /// then (`getEffectiveUnreadInfo`).
    marker_newest: bool,
    /// The newest event of the account's own held: it reads what is before
    /// it in its timeline.
    own_newest: Option<OwnedEventId>,
    /// Where the newest hole in the events held is, if there is one, and what
    /// was read down to it.
    hole: Option<Hole>,
}

/// A room that is shown keeps its events over a sync that skipped part of the
/// room, with the hole between them (`RoomEventCache::inner_gaps`): what is in
/// it is not held, though events before it are.
struct Hole {
    /// The place of the first event before it.
    at: usize,
    all_read: bool,
    main_read: bool,
    main_receipt: bool,
    thread_read: HashSet<OwnedEventId>,
}

impl Walk {
    /// Notes the hole right before the event at `at`.
    fn note_hole(&mut self, at: usize) {
        self.hole = Some(Hole {
            at,
            all_read: self.all_read,
            main_read: self.main_read,
            main_receipt: self.main_receipt,
            thread_read: self.thread_read.clone(),
        });
    }

    /// Whether every highlight the homeserver counts beyond the messages
    /// held is a thread's (`main_receipt`).
    fn rest_in_threads(&self) -> bool {
        match &self.hole {
            Some(hole) => hole.main_receipt,
            None => self.main_receipt,
        }
    }

    /// What the receipts held read of what is not held: of what is in the
    /// newest hole, or else older than everything held.
    fn through(&self) -> Through {
        let (all, main, threads) = match &self.hole {
            Some(hole) => (hole.all_read, hole.main_read, &hole.thread_read),
            None => (self.all_read, self.main_read, &self.thread_read),
        };
        Through {
            all,
            main: all || main,
            threads: Arc::new(threads.clone()),
        }
    }

    /// Nothing is missing before the newest event held, back to the room's
    /// start.
    fn reaches_start(&self) -> bool {
        self.start && self.hole.is_none()
    }
}

/// Whether the event is one of the account's own that says the user read what
/// came before it. A change of the pinned messages does not: Dirac makes one
/// by itself at its start that it could not make before it was closed
/// (`kept`), and nobody has seen what came meanwhile.
fn tells_read(peek: &Peek, me: &str) -> bool {
    peek.sender == me && peek.kind != super::pins::PINS
}

/// Goes over the events held, newest first, placing each against the
/// receipts held: an event is read when a receipt in its scope is at it or
/// after it.
async fn walk(
    cache: &RoomEventCache,
    me: &str,
    reads: &Reads,
    scan: &Scan,
    tally: &Tally<'_>,
) -> Walk {
    let mut walk = Walk::default();
    let pagination = cache.pagination();
    // How many events with an ID come after the newest hole.
    let mut to_hole = cache
        .inner_gaps()
        .await
        .ok()
        .and_then(|gaps| gaps.last().map(|gap| gap.events_after.len()));
    let mut index = 0usize;
    let mut met_notice = false;
    let _ = cache
        .rfind_map_event_in_memory_by(|event| {
            let at = index;
            index += 1;
            if at == 0 {
                // Read with the events: the SDK sets it when a fetch of
                // history reaches the start, and clears it under the same
                // lock as it unloads events.
                walk.start = matches!(
                    pagination.status().get(),
                    PaginationStatus::Idle {
                        hit_timeline_start: true
                    }
                );
            }
            let id = event.event_id();
            if id.is_some() {
                match to_hole {
                    Some(0) => {
                        walk.note_hole(at);
                        to_hole = None;
                    }
                    Some(left) => to_hole = Some(left - 1),
                    None => {}
                }
            }
            let peeked = peek(event);
            let root = peeked.as_ref().and_then(thread_root);
            if let Some(id) = id {
                walk.at.insert(id.to_owned(), at);
                if walk.newest.is_none() {
                    walk.newest = Some(id.to_owned());
                }
                if reads.unthreaded.contains(id) {
                    walk.all_read = true;
                }
                walk.main_receipt |= reads.main.contains(id);
                if reads.main.contains(id) || reads.fully_read.as_deref() == Some(id) {
                    walk.main_read = true;
                }
                if reads.fully_read.as_deref() == Some(id) && !met_notice {
                    walk.marker_newest = true;
                }
                if let Some(root) = &root
                    && reads.threads.get(root).is_some_and(|t| t.contains(id))
                {
                    walk.thread_read.insert(root.clone());
                }
            }
            let peek = peeked?;
            if tells_read(&peek, me) {
                if walk.own_newest.is_none() {
                    walk.own_newest = id.map(ToOwned::to_owned);
                }
                if is_join(&peek) {
                    // Nothing before it was ever unread for the account.
                    walk.all_read = true;
                } else if let Some(root) = &root {
                    walk.thread_read.insert(root.clone());
                } else {
                    walk.main_read = true;
                    walk.main_receipt = true;
                }
            }
            if is_notice(&peek) && !met_notice {
                met_notice = true;
                walk.latest_unread = Some(!(walk.all_read || walk.main_read));
            }
            let id = id?;
            if peek.sender == me {
                return None;
            }
            let removed = peek.unsigned.redacted_because.is_some();
            let read = walk.all_read
                || match &root {
                    Some(root) => walk.thread_read.contains(root),
                    None => {
                        walk.main_read
                            || reads.threads.contains_key(id)
                            || scan.own_replies.contains(id)
                    }
                };
            if removed {
                walk.not_ours += u32::from(!read);
                return None;
            }
            if read {
                if root.is_none() && !walk.all_read && !walk.main_receipt {
                    walk.not_ours += pushed(event, &peek).mentions;
                }
                return None;
            }
            let replacement = is_replacement(&peek);
            if !is_message(&peek) && !replacement {
                return None;
            }
            let bundled = Revision::bundled(&peek);
            let held = scan.revisions.get(id);
            let revision = latest_revision(&peek, held.into_iter().flatten().chain(&bundled));
            match tally.event(event, &peek, revision) {
                Tallied::Edit(edit) => walk.edits.push(edit),
                Tallied::Counts(counts) if !replacement => walk.found.push(Found {
                    id: id.to_owned(),
                    root,
                    ts: peek.origin_server_ts.unwrap_or_default(),
                    counts,
                    revision: revision.map(|r| r.id.clone()),
                    encrypted: peek.kind == "m.room.encrypted",
                    pushed: pushed(event, &peek),
                    event: event.clone(),
                }),
                Tallied::Counts(_) => {}
            }
            None::<()>
        })
        .await;
    walk
}

/// A count's view of one unread message, for the unknown counts.
struct Held {
    root: Option<OwnedEventId>,
    encrypted: bool,
    pushed: Counts,
}

/// How many sealed messages no longer held one count looks up at most, to
/// find them decrypted.
const SEALED_LOOKUPS: usize = 16;

/// How many unread messages of a room's record one count looks up at most
/// in the event cache: the others count as the record says meanwhile, and
/// the next count looks them up.
const PLACEHOLDER_LOOKUPS: usize = 64;

/// The rooms' counts, and what makes them.
pub(crate) struct Book {
    /// What events were found to be by the rules, and the account's names.
    pub matcher: Matcher,
    memories: Mutex<HashMap<OwnedRoomId, Arc<tokio::sync::Mutex<Memory>>>>,
    published: Mutex<HashMap<OwnedRoomId, Counting>>,
    /// What a list showed last of a room nothing is published of yet, from
    /// the SDK's counts (`Book::shown`): it stays while a sync is being
    /// taken in, until the SDK's next settled counts or the room's own.
    guessed: Mutex<HashMap<OwnedRoomId, Counting>>,
    /// A room whose published state changed.
    changed: broadcast::Sender<OwnedRoomId>,
    /// The rules the account counts by, as they change, once the driver
    /// runs: a count by other (older) rules is handed back, but it neither
    /// changes the room's memory nor is published.
    rules: Mutex<Option<watch::Receiver<Arc<Rules>>>>,
    /// Rooms forgotten while a count held or waited for their memory: that
    /// memory stays the room's only one, and is emptied under its lock.
    forgotten: Mutex<HashSet<OwnedRoomId>>,
    /// Attributed highlight lookup for unexplained mentions in unloaded history.
    highlights: Highlights,
    /// The unread messages nobody here holds, as the homeserver lists them.
    listed: Listed,
    /// The reads made on this device.
    own: OwnReads,
    /// The unread marks set and cleared on this device.
    marks: OwnMarks,
    /// The threads the account's own receipts of this run's syncs are for,
    /// by room: the homeserver gives one count for the whole room, and a
    /// read of any thread takes that count back.
    threads_read: Mutex<HashMap<OwnedRoomId, HashSet<OwnedEventId>>>,
    /// The messages the homeserver's list of notifications says were read,
    /// by room: they are read here too, as v1.9.3 remembered them.
    server_read: Mutex<HashMap<OwnedRoomId, HashSet<OwnedEventId>>>,
    /// Rooms to count again, for the driver.
    again: broadcast::Sender<OwnedRoomId>,
    /// Rooms whose count found a sync applied in part and published
    /// nothing: counted again once the SDK has applied it whole
    /// (`Book::take_unsettled`), whether or not a later sync brings them.
    unsettled: Mutex<HashSet<OwnedRoomId>>,
    /// Those of them a consumer asked for and nothing is published of yet:
    /// the driver counts them also before the room list has loaded.
    owed: Mutex<HashSet<OwnedRoomId>>,
    /// Where each room's published state is kept on the device, once the
    /// account restored it (`restore`).
    checkpoint: Mutex<Option<Arc<Checkpoint>>>,
    /// The rooms whose published state is still their record's: until a
    /// sync of this run is taken in whole, the stores may hold a response
    /// in part, and the record stands (`count`).
    restored: Mutex<HashSet<OwnedRoomId>>,
    /// The rooms a sync of this run brought, taken from `brought`: only
    /// their counts are kept as their records. A room's state from the run
    /// before may be in the stores in part, and only the room's own news
    /// shows it is current again.
    fresh: Mutex<Fresh>,
    /// The book keeps records (`keep_records`): nothing counts from the
    /// stores before a sync of this run is taken in whole, since they may
    /// hold one of the run before in part, which only a record covers.
    /// Without records, the rooms count from the stores at once as before,
    /// provisional until that sync.
    strict: std::sync::atomic::AtomicBool,
    /// The last `seq` given a notification, and per room the highest
    /// (`Notification::seq`): a count takes in the room's, and a room shown
    /// read with it has read every notification up to it (`Unread::told`).
    told_last: std::sync::atomic::AtomicU64,
    told_rooms: Mutex<HashMap<OwnedRoomId, u64>>,
    /// The last number given to what read a room (`Counting::reads`).
    reads_last: std::sync::atomic::AtomicU64,
    /// Tests: holds the next count before it looks at the room.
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
    /// Tests: runs once the next count, or the next record restored, has made
    /// every check before it publishes, right before it takes the lock it
    /// publishes under.
    #[cfg(test)]
    pub before_publishing: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    /// Tests: runs as a list has the room's state, before it looks at the
    /// marks made here (`Book::shown`).
    #[cfg(test)]
    pub before_marks: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    /// Tests: how many counts found a sync applied in part, and published
    /// nothing.
    #[cfg(test)]
    pub skipped_unsettled: std::sync::atomic::AtomicUsize,
}

/// The rooms the syncs of this run brought (`Book::fresh`).
#[derive(Default)]
struct Fresh {
    brought: Option<broadcast::Receiver<Arc<RoomUpdates>>>,
    rooms: HashSet<OwnedRoomId>,
    /// Some were missed: every room counts as brought.
    all: bool,
}

impl Fresh {
    /// Takes in the syncs sent so far. Called while what the syncs applied
    /// is held whole, so every sync taken in here is applied.
    fn take(&mut self) {
        let Some(brought) = &mut self.brought else {
            return;
        };
        loop {
            match brought.try_recv() {
                Ok(updates) => self.rooms.extend(updates.joined.keys().cloned()),
                Err(broadcast::error::TryRecvError::Lagged(_)) => self.all = true,
                Err(_) => return,
            }
        }
    }

    fn has(&self, room_id: &RoomId) -> bool {
        self.all || self.rooms.contains(room_id)
    }
}

/// Tests: where a held count waits, and what lets it go on.
#[cfg(test)]
#[derive(Default)]
pub struct Hold {
    pub reached: tokio::sync::Notify,
    pub go: tokio::sync::Notify,
}

impl Default for Book {
    fn default() -> Self {
        Self {
            matcher: Matcher::default(),
            memories: Mutex::default(),
            published: Mutex::default(),
            guessed: Mutex::default(),
            // At the start of a large account every room is counted at
            // once; a consumer that falls behind starts over.
            changed: broadcast::channel(1024).0,
            rules: Mutex::default(),
            forgotten: Mutex::default(),
            highlights: Highlights::default(),
            listed: Listed::default(),
            own: OwnReads::default(),
            marks: OwnMarks::default(),
            threads_read: Mutex::default(),
            server_read: Mutex::default(),
            again: broadcast::channel(1024).0,
            unsettled: Mutex::default(),
            owed: Mutex::default(),
            checkpoint: Mutex::default(),
            restored: Mutex::default(),
            fresh: Mutex::default(),
            strict: std::sync::atomic::AtomicBool::new(false),
            // Rising also across a sign-in or session started again in one
            // run of the process, which a notifier may follow on: from the
            // device's clock (it orders the numbers, it judges nothing), a
            // thousand and more per millisecond, within what JSON's numbers
            // hold exactly.
            told_last: std::sync::atomic::AtomicU64::new(
                u64::from(matrix_sdk::ruma::MilliSecondsSinceUnixEpoch::now().get())
                    .saturating_mul(1024),
            ),
            told_rooms: Mutex::default(),
            reads_last: std::sync::atomic::AtomicU64::new(0),
            #[cfg(test)]
            hold: Mutex::default(),
            #[cfg(test)]
            publications: Mutex::default(),
            #[cfg(test)]
            panic_once: std::sync::atomic::AtomicBool::new(false),
            #[cfg(test)]
            forget_before_publishing: std::sync::atomic::AtomicBool::new(false),
            #[cfg(test)]
            before_publishing: Mutex::default(),
            #[cfg(test)]
            before_marks: Mutex::default(),
            #[cfg(test)]
            skipped_unsettled: std::sync::atomic::AtomicUsize::new(0),
        }
    }
}

impl Book {
    /// The room's state for a list: as last published, or, before the room
    /// was counted, what the SDK counts from the events the sync gave. Never
    /// counts, nor waits for a sync response being taken in, so a list waits
    /// for nothing; the count that follows refines it.
    pub async fn shown(&self, room: &Room, rules: &Arc<Rules>) -> Counting {
        let mut counting = self.shown_or_guessed(room, rules).await;
        #[cfg(test)]
        if let Some(before) = self.before_marks.lock().unwrap().take() {
            before();
        }
        // A room not counted yet goes by the marks made here as well: one the
        // user cleared before a close, say, that the homeserver has still.
        // With what is published now: a mark may have come and gone since it
        // was read above, and under its lock none does (`Book::show_mark`).
        let published = self.published.lock().unwrap();
        if let Some(marked) = self.marks.of(room.room_id()) {
            counting.marked_unread = Some(marked);
        } else if let Some(now) = published.get(room.room_id()) {
            counting.marked_unread = now.marked_unread;
        }
        drop(published);
        counting
    }

    /// What `shown` shows but for the marks made here, which a room not
    /// published does not have.
    async fn shown_or_guessed(&self, room: &Room, rules: &Arc<Rules>) -> Counting {
        if let Some(counting) = self.published(room.room_id()) {
            return counting;
        }
        let kind = RoomKind {
            direct: room.is_direct().await.unwrap_or(false),
            encrypted: room.encryption_state().is_encrypted(),
        };
        // Not waiting for a response being taken in now: a large one keeps
        // its rooms' events coming for a second or more after their infos,
        // and the list would wait for all of it. A response being taken in
        // is a sync not settled: the one rule below decides for both, and
        // the count is pending (provisional, nothing read from it) until the
        // book counts the room.
        let applied = room.client().try_hold_applied_sync();
        if let Some(counting) = self.published(room.room_id()) {
            return counting;
        }
        // A sync of the run before held in part (nothing applied in this run
        // while the book is strict) is no evidence either: u-durable's rule.
        let settled = applied.as_ref().is_some_and(|applied| {
            applied.state.settled() && !(applied.state.applied == 0 && self.strict())
        });
        if !settled {
            // The room's info may be ahead of its events, or hold a sync of
            // the run before in part: nothing new to go by. What the list
            // showed of the room stays; with nothing shown, nothing yet.
            let guessed = self.guessed.lock().unwrap().get(room.room_id()).cloned();
            return match guessed {
                Some(guessed) => Counting {
                    kind,
                    rules: rules.clone(),
                    ..guessed
                },
                None => Counting::pending(kind, rules),
            };
        }
        let counts = sdk_counts(room);
        let sliding = room.unread_notification_counts();
        let mut guessed = Counting {
            counts,
            kind,
            entries: Arc::default(),
            pending: true,
            unknown: Unknown {
                total: clamp_u32(sliding.notification_count).saturating_sub(counts.notifications),
                highlight: clamp_u32(sliding.highlight_count).saturating_sub(counts.mentions),
            },
            server: ServerUnread::default(),
            latest_unread: counts.messages > 0,
            unread_threads: Arc::default(),
            through: Through::default(),
            rules: rules.clone(),
            provisional: true,
            marked_unread: None,
            checked: 0,
            receipts: Arc::default(),
            frontier: None,
            told: 0,
            reads: 0,
            estimated_at: 0,
            whole: false,
            main_whole: false,
            floor: None,
            attributed_blocked: 0,
        };
        // One the homeserver has taken too, until its receipt or something
        // newer comes: the SDK's counts change with either.
        for read in &self.own.of(room.room_id()).reads {
            if !read.taken() || read.counted == Some(own::sdk_count(room)) {
                guessed.take_read(read);
            }
        }
        // Kept while the lease holds the SDK's state still: a later guess
        // is made from the same state or a newer one. A publication made
        // meanwhile goes before it (under the lock it is made under).
        let published = self.published.lock().unwrap();
        if let Some(counting) = published.get(room.room_id()) {
            return counting.clone();
        }
        self.guessed
            .lock()
            .unwrap()
            .insert(room.room_id().to_owned(), guessed.clone());
        drop(published);
        drop(applied);
        guessed
    }

    /// The next notification's `seq`, of a notification of this room.
    pub(crate) fn stamp(&self, room_id: &RoomId) -> u64 {
        let mut rooms = self.told_rooms.lock().unwrap();
        let seq = self
            .told_last
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        rooms.insert(room_id.to_owned(), seq);
        seq
    }

    /// The highest `seq` given a notification so far, of any room.
    pub(crate) fn stamped(&self) -> u64 {
        self.told_last.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// The highest `seq` given a notification of the room.
    fn told_of(&self, room_id: &RoomId) -> u64 {
        self.told_rooms
            .lock()
            .unwrap()
            .get(room_id)
            .copied()
            .unwrap_or(0)
    }

    fn memory(&self, room_id: &RoomId) -> Arc<tokio::sync::Mutex<Memory>> {
        self.memories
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

    /// The room's state as last published.
    pub fn published(&self, room_id: &RoomId) -> Option<Counting> {
        self.published.lock().unwrap().get(room_id).cloned()
    }

    /// Shows the user's unread marks of the room as they are now in what is
    /// published. A mark changes no count, so it does not wait for one: a
    /// count reads the room's stores, which a busy device can keep for half
    /// a second and more. The count it asks for follows all the same.
    fn show_mark(&self, room_id: &RoomId) {
        let changed = {
            let mut published = self.published.lock().unwrap();
            let marked = self.marks.of(room_id);
            if let Some(counting) = published.get_mut(room_id) {
                let changed = counting.marked_unread != marked;
                tracing::debug!(target: "dirac_core::reads_trace", %room_id, ?marked, changed, "show mark");
                counting.marked_unread = marked;
                changed
            } else {
                // A list may show it all the same (`shown`).
                tracing::debug!(target: "dirac_core::reads_trace", %room_id, ?marked, "show mark: nothing published");
                true
            }
        };
        if changed {
            let _ = self.changed.send(room_id.to_owned());
        }
    }

    /// Shows a read as the count that takes it in will, before that count.
    /// That count alone is published next (`OwnReads::shown_after`): one
    /// that was on its way before the read would show what the user just
    /// read.
    fn show_read(&self, room_id: &RoomId, read: &own::OwnRead) {
        {
            let mut published = self.published.lock().unwrap();
            let Some(counting) = published.get_mut(room_id) else {
                return;
            };
            if !counting.take_read(read) {
                return;
            }
            let mut shown = self.own.shown.lock().unwrap();
            shown.insert(room_id.to_owned(), read.id);
        }
        let _ = self.changed.send(room_id.to_owned());
    }

    /// Something of the room that its streams show changed, and no count.
    pub(super) fn look_again(&self, room_id: &RoomId) {
        let _ = self.changed.send(room_id.to_owned());
    }

    /// The room's state: as last published, or counted now when it was not
    /// counted yet, or counted by other rules while nothing follows the
    /// rules. Where the driver follows them, a room counted by other rules
    /// is counted again by it: every consumer shows the same publication
    /// until then, the room list (`shown`) as much as this.
    pub async fn get(&self, room: &Room, rules: &Arc<Rules>) -> Counting {
        match self.published(room.room_id()) {
            Some(counting) if Arc::ptr_eq(&counting.rules, rules) || self.follows_rules() => {
                counting
            }
            // Boxed: a count is a large future, and the commands and streams
            // that ask for it keep theirs small (`WORK_BUDGET`).
            _ => Box::pin(self.count(room, rules)).await,
        }
    }

    /// Remembers that the homeserver's list of notifications says this
    /// message was read, and has the room counted again if it was unread.
    pub fn remember_read(&self, room_id: &RoomId, event_id: &EventId) {
        let added = self
            .server_read
            .lock()
            .unwrap()
            .entry(room_id.to_owned())
            .or_default()
            .insert(event_id.to_owned());
        // Counted again whether it was unread or not: the room's record
        // keeps it, so that a stale page cannot bring it back after a
        // restart either.
        if added {
            let _ = self.again.send(room_id.to_owned());
        }
    }

    /// The account has another name in the room: the rules read it anew, and
    /// the room is counted again by it.
    pub fn renamed_in(&self, room_id: &RoomId) {
        self.matcher.forget_name(room_id);
        let _ = self.again.send(room_id.to_owned());
    }

    fn server_read(&self, room_id: &RoomId) -> HashSet<OwnedEventId> {
        self.server_read
            .lock()
            .unwrap()
            .get(room_id)
            .cloned()
            .unwrap_or_default()
    }

    /// Notes the threads the account's receipts in a sync are for.
    fn note_threads_read(&self, room_id: &RoomId, update: &JoinedRoomUpdate, user_id: &UserId) {
        let threads: Vec<OwnedEventId> = update
            .ephemeral
            .iter()
            .flat_map(|event| own_slots(event.json().get(), user_id.as_str()))
            .filter_map(|(_, scope, _)| OwnedEventId::try_from(scope).ok())
            .collect();
        if !threads.is_empty() {
            self.threads_read
                .lock()
                .unwrap()
                .entry(room_id.to_owned())
                .or_default()
                .extend(threads);
        }
    }

    /// Notes the room's unread mark in a sync; whether it shows otherwise now.
    fn note_mark(&self, room_id: &RoomId, update: &JoinedRoomUpdate) -> bool {
        let mut changed = false;
        for event in &update.account_data {
            // Only the stable type, which is the one written here.
            let kind = event.get_field::<String>("type").ok().flatten();
            if kind.as_deref() != Some("m.marked_unread") {
                continue;
            }
            let content = event.get_field::<serde_json::Value>("content");
            let unread = content.ok().flatten().is_some_and(|c| c["unread"] == true);
            changed |= self.marks.came(room_id, unread);
        }
        changed
    }

    /// The room's unread messages that are only listed, and sealed.
    async fn sealed_listed(&self, room_id: OwnedRoomId) -> Vec<TimelineEvent> {
        let memory = self.memory(&room_id);
        let memory = memory.lock().await;
        let candidates = memory.candidates.values();
        candidates
            .filter(|candidate| candidate.listed && is_sealed(&candidate.event))
            .map(|candidate| candidate.event.clone())
            .collect()
    }

    /// Forgets a room that is gone.
    pub fn forget(&self, room_id: &RoomId) {
        {
            let mut memories = self.memories.lock().unwrap();
            match memories.get(room_id) {
                // A count holds the memory or waits for it: a second one
                // made now would let two counts run at once.
                Some(memory) if Arc::strong_count(memory) > 1 => {
                    self.forgotten.lock().unwrap().insert(room_id.to_owned());
                }
                _ => {
                    memories.remove(room_id);
                }
            }
        }
        self.highlights.forget(room_id);
        self.listed.forget(room_id);
        self.own.forget(room_id);
        self.marks.forget(room_id);
        self.threads_read.lock().unwrap().remove(room_id);
        self.server_read.lock().unwrap().remove(room_id);
        self.restored.lock().unwrap().remove(room_id);
        let mut published = self.published.lock().unwrap();
        published.remove(room_id);
        self.guessed.lock().unwrap().remove(room_id);
        // Under the same lock as a publication queues its record.
        if let Some(checkpoint) = self.checkpoint() {
            checkpoint.remove(room_id);
        }
    }

    /// Where the rooms' published states are kept, once restored.
    pub(crate) fn checkpoint(&self) -> Option<Arc<Checkpoint>> {
        self.checkpoint.lock().unwrap().clone()
    }

    /// Whether the room's published state is still its record's.
    pub fn is_restored(&self, room_id: &RoomId) -> bool {
        self.restored.lock().unwrap().contains(room_id)
    }

    /// Which of a room's unread messages (`rows`) nothing the device holds
    /// now reads or removes, for a list of them (`evidence`).
    #[cfg(test)]
    pub async fn still_unread(&self, room: &Room, rows: &[&Counted]) -> Vec<bool> {
        let recorded = match self.published(room.room_id()) {
            Some(counting) => counting.frontier,
            _ => None,
        };
        self.evidence(room, rows, recorded.as_deref())
            .await
            .into_iter()
            .map(|evidence| evidence == Evidence::Unread)
            .collect()
    }

    /// What the device holds now says of each of a room's unread messages
    /// (`rows`): a record's row is checked again before it shows, and so is
    /// a row of the homeserver's list. A row is read by a receipt in its
    /// scope at it or after it, by the account's own message after it in
    /// its scope or its join, a thread's by a reply of the account's own in
    /// the thread, a message by a receipt or own reply in the thread it
    /// starts; removed by a redaction; read by the homeserver's list. Of a
    /// room still showing its record (`recorded`: the receipts it was
    /// counted against), a row not held that a receipt the record did not
    /// know may read, the device cannot place: uncertain.
    pub async fn evidence(
        &self,
        room: &Room,
        rows: &[&Counted],
        recorded: Option<&BTreeSet<Slot>>,
    ) -> Vec<Evidence> {
        let Some((cache, _handles)) = crate::util::room_event_cache(room).await else {
            return vec![Evidence::Uncertain; rows.len()];
        };
        // The event each row stands for: an edit of a message read before
        // by the edit.
        let event_of = |row: &Counted| match (&row.edit, &row.revision) {
            (Some(_), Some(revision)) => revision.clone(),
            _ => row.id.clone(),
        };
        // The threads of the rows, and the threads a row may start.
        let roots: HashSet<OwnedEventId> = rows
            .iter()
            .flat_map(|row| match &row.root {
                Some(root) => vec![root.clone()],
                None => vec![row.id.clone(), event_of(row)],
            })
            .collect();
        let own = self.own.of(room.room_id());
        let mut reads = Reads::load(room, &roots).await;
        // As the count takes them: a list is checked again when the count
        // changes, which their receipts coming back do not change any more.
        reads.take_own(&own);
        let mut server_read = self.server_read(room.room_id());
        server_read.extend(own.messages().cloned());
        let me = room.own_user_id().as_str();
        let wanted: HashSet<OwnedEventId> = rows.iter().map(|row| event_of(row)).collect();
        let (mut all, mut main) = (false, false);
        let mut threads: HashSet<OwnedEventId> = HashSet::new();
        let mut own_replies: HashSet<OwnedEventId> = HashSet::new();
        let mut held: HashSet<OwnedEventId> = HashSet::new();
        let mut placed: HashMap<OwnedEventId, bool> = HashMap::new();
        let mut redacted: HashSet<OwnedEventId> = HashSet::new();
        let _ = cache
            .rfind_map_event_in_memory_by(|event| {
                if let Some(id) = event.event_id() {
                    held.insert(id.to_owned());
                }
                let peeked = peek(event)?;
                if let Some(target) = redaction_target(&peeked) {
                    redacted.insert(target);
                }
                let root = thread_root(&peeked);
                if let Some(id) = event.event_id() {
                    if reads.unthreaded.contains(id) {
                        all = true;
                    }
                    if reads.main.contains(id) || reads.fully_read.as_deref() == Some(id) {
                        main = true;
                    }
                    if let Some(root) = &root
                        && reads.threads.get(root).is_some_and(|t| t.contains(id))
                    {
                        threads.insert(root.clone());
                    }
                }
                if tells_read(&peeked, me) {
                    if is_join(&peeked) {
                        all = true;
                    } else if let Some(root) = &root {
                        threads.insert(root.clone());
                        own_replies.insert(root.clone());
                    } else {
                        main = true;
                    }
                }
                if let Some(id) = event.event_id()
                    && wanted.contains(id)
                {
                    let read = all
                        || peeked.unsigned.redacted_because.is_some()
                        || match &root {
                            Some(root) => threads.contains(root),
                            None => main,
                        };
                    placed.insert(id.to_owned(), read);
                }
                None::<()>
            })
            .await;
        // A receipt in a scope that the record was not counted against, on
        // an event not held: it may be after the row, or not.
        let unknown_receipt = |scope: &str, events: &HashSet<OwnedEventId>| {
            let Some(recorded) = recorded else {
                return false;
            };
            events.iter().any(|event| {
                !held.contains(event)
                    && !["m.read", "m.read.private", "m.fully_read"]
                        .iter()
                        .any(|kind| {
                            recorded.contains(&(
                                (*kind).to_owned(),
                                scope.to_owned(),
                                event.clone(),
                            ))
                        })
            })
        };
        let mut evidence = Vec::with_capacity(rows.len());
        for row in rows {
            let event = event_of(row);
            let root = row.root.as_deref();
            // A message that starts a thread is read by its thread.
            let by_thread = |id: &OwnedEventId| {
                root.is_none() && (reads.threads.contains_key(id) || own_replies.contains(id))
            };
            let mut removed = [&row.id, &event]
                .into_iter()
                .any(|id| redacted.contains(id));
            for id in [&row.id, &event] {
                if !removed && !held.contains(id) {
                    // Removed while it was not held: the event cache keeps
                    // it redacted.
                    removed = matches!(
                        cache.find_event(id).await,
                        Ok(Some(found)) if peek(&found).is_some_and(|p| p.unsigned.redacted_because.is_some())
                    );
                }
            }
            if removed {
                evidence.push(Evidence::Removed);
                continue;
            }
            let read = [&row.id, &event]
                .into_iter()
                .any(|id| server_read.contains(id) || by_thread(id))
                || placed
                    .get(&event)
                    .copied()
                    .unwrap_or_else(|| reads.names(&event, root));
            if read {
                evidence.push(Evidence::Read);
                continue;
            }
            // Held or not: a receipt not held is older than everything held
            // or newer than it (not come yet), and nothing tells which.
            // A read position only places the events the device holds.
            // The homeserver can list a newer event before sync brings it.
            let unplaced = !placed.contains_key(&event)
                && (all
                    || match root {
                        Some(root) => threads.contains(root),
                        None => main,
                    });
            let uncertain = unplaced
                || unknown_receipt("", &reads.unthreaded)
                || match root {
                    Some(root) => reads
                        .threads
                        .get(root)
                        .is_some_and(|events| unknown_receipt(root.as_str(), events)),
                    None => {
                        let mut events = reads.main.clone();
                        events.extend(reads.fully_read.clone());
                        unknown_receipt("main", &events)
                    }
                };
            evidence.push(if uncertain {
                Evidence::Uncertain
            } else {
                Evidence::Unread
            });
        }
        evidence
    }

    /// What each message the homeserver's list says is unread (`room`,
    /// `source` as the list has it, `root`) is now. The room's count may
    /// exclude it for now (`Counting::may_be_unread`); a room not counted
    /// yet says nothing against the list. Whatever the count, what the
    /// device holds decides first (`Book::evidence`): a message redacted is
    /// removed, one a receipt, an own message or the list itself read is
    /// read. One the device does not hold is read too where it was sent
    /// (`ServerRow::sent`) before a message read up to. A row the device
    /// cannot place against a read position stays uncertain until it can be
    /// checked again.
    pub async fn server_rows(&self, rules: &Arc<Rules>, rows: &[ServerRow]) -> Vec<Evidence> {
        let mut verdicts = vec![Evidence::Unread; rows.len()];
        let mut by_room: HashMap<OwnedRoomId, Vec<usize>> = HashMap::new();
        for (index, row) in rows.iter().enumerate() {
            by_room
                .entry(row.room.room_id().to_owned())
                .or_default()
                .push(index);
        }
        for indices in by_room.into_values() {
            let room = &rows[indices[0]].room;
            let counting = self.get(room, rules).await;
            let counted = self.published(room.room_id()).is_some();
            let asked: Vec<Counted> = indices
                .iter()
                .map(|&index| Counted {
                    id: rows[index].event.clone(),
                    root: rows[index].root.clone(),
                    ts: 0,
                    counts: Counts::default(),
                    revision: None,
                    edit: None,
                    unknown_author: false,
                    encrypted: false,
                    pushed: Counts::default(),
                })
                .collect();
            let asked_roots = asked.iter().filter_map(|row| row.root.clone()).collect();
            let refs: Vec<&Counted> = asked.iter().collect();
            let recorded = counting.frontier.clone();
            let evidence = self.evidence(room, &refs, recorded.as_deref()).await;
            let cache = crate::util::room_event_cache(room).await;
            let mut read_up_to = None;
            for ((&index, evidence), asked) in indices.iter().zip(evidence).zip(&asked) {
                let held = match &cache {
                    Some((cache, _handles)) => unread::holds(cache, &asked.id).await,
                    None => false,
                };
                if let Some((cache, _handles)) = &cache
                    && evidence.may_still_be_unread()
                    && !held
                    && let Some(sent) = match listed::time_of(cache, &asked.id).await {
                        None => rows[index].sent,
                        sent => sent,
                    }
                {
                    if read_up_to.is_none() {
                        read_up_to = Some(self.read_up_to(room, cache, &asked_roots).await);
                    }
                    let root = asked.root.as_deref();
                    if (read_up_to.iter().flatten())
                        .any(|(scope, time)| listed::in_scope(scope, root) && sent < *time)
                    {
                        verdicts[index] = Evidence::Read;
                        continue;
                    }
                }
                verdicts[index] = match evidence {
                    Evidence::Unread if counted => {
                        if counting.may_be_unread(&asked.id, asked.root.as_deref(), held) {
                            Evidence::Unread
                        } else {
                            Evidence::Uncertain
                        }
                    }
                    verdict => verdict,
                };
            }
        }
        verdicts
    }

    /// [`notification_id_was_read`], as the room's count has it: also by a
    /// read made here whose receipt is not back yet. The page asks as the
    /// count drops, which the receipt does not change any more.
    pub(super) async fn banner_was_read(
        &self,
        room: &Room,
        event_id: &EventId,
        links: Option<&Links>,
        stored_chunks: usize,
    ) -> bool {
        let own = self.own.of(room.room_id());
        let Some(by) = read_by(room, event_id, links, None, Some(&own)).await else {
            return true;
        };
        read_in_cache(room, event_id, &by, stored_chunks)
            .await
            .unwrap_or(false)
    }

    /// The scopes the account read the room in (as in a `Slot`; `roots`: the
    /// threads that matter), here or elsewhere, each with when the message
    /// was sent that it read up to, where the device knows it.
    async fn read_up_to(
        &self,
        room: &Room,
        cache: &RoomEventCache,
        roots: &HashSet<OwnedEventId>,
    ) -> Vec<(String, u64)> {
        let mut reads = Reads::load(room, roots).await;
        reads.take_own(&self.own.of(room.room_id()));
        let mut read = vec![("", reads.unthreaded)];
        reads.main.extend(reads.fully_read);
        read.push(("main", reads.main));
        for (root, events) in &reads.threads {
            read.push((root.as_str(), events.clone()));
        }
        let mut up_to = Vec::new();
        for (scope, events) in read {
            for event in events {
                if let Some(time) = listed::time_of(cache, &event).await {
                    up_to.push((scope.to_owned(), time));
                }
            }
        }
        up_to
    }

    /// A room's unread messages (`rows`) as they read now, for a list of
    /// them (`unread::as_they_read`); `None` for one that cannot be read
    /// here. A row shows only where nothing the device holds now reads or
    /// removes it, by the evidence the count goes by, nor, for a count that
    /// uses the room's record (`recorded`: the receipts the record was
    /// counted against), cannot place it (`evidence`); and as it reads by
    /// the latest edit the device holds. A record's rows wait for a sync of
    /// this run. Decided by the count the rows came from, whatever was
    /// published since.
    pub async fn rows(
        &self,
        room: &Room,
        cache: &RoomEventCache,
        rows: &[&Counted],
        recorded: Option<&BTreeSet<Slot>>,
    ) -> Vec<Option<(String, serde_json::Value)>> {
        // A record's rows wait for a sync of this run: what became of them
        // while the device was off comes with it.
        if recorded.is_some() && room.client().sync_applied().borrow().applied == 0 {
            return vec![None; rows.len()];
        }
        let mut read = unread::as_they_read(cache, rows).await;
        let evidence = self.evidence(room, rows, recorded).await;
        for ((read, evidence), row) in read.iter_mut().zip(evidence).zip(rows) {
            // Shown only as it reads by the latest edit the device holds: a
            // later one than the row was counted by may count otherwise, and
            // the row waits for the room to be counted again.
            let author = row.edit.as_ref().map(|(author, _)| author.as_str());
            let edited_since = unread::latest_edit_id(cache, &row.id, author)
                .await
                .is_some_and(|latest| latest != row.revision);
            if evidence != Evidence::Unread || edited_since {
                *read = None;
            }
        }
        read
    }

    /// Keeps the rooms' published states on the device from here on
    /// (`checkpoint`). For an account starting, before its sync starts, and
    /// only where the backend runs the account alone.
    pub fn keep_records(&self, client: &Client) {
        if self.checkpoint().is_some() {
            return;
        }
        self.fresh.lock().unwrap().brought = Some(client.subscribe_to_all_room_updates_shared());
        self.strict.store(true, std::sync::atomic::Ordering::SeqCst);
        *self.checkpoint.lock().unwrap() = Some(Arc::new(Checkpoint::new(client.clone())));
    }

    /// Shows each joined room as its record on the device says, where it
    /// has one that counts (`checkpoint`), and removes the records that do
    /// not. Nothing waits for it: a room counted meanwhile, or any room once
    /// a sync of this run is taken in, keeps what it has. Keeps the records
    /// from here on too (`keep_records`).
    pub async fn restore(&self, client: &Client, rules: &Arc<Rules>) {
        self.keep_records(client);
        let Some(checkpoint) = self.checkpoint() else {
            return;
        };
        stream::iter(client.joined_rooms())
            .for_each_concurrent(8, |room| {
                let checkpoint = checkpoint.clone();
                async move {
                    if let Some(rejected) = self.restore_room(client, &room, rules).await {
                        tracing::debug!(room_id = %room.room_id(), rejected, "unread record not restored");
                        // Removed, unless the room was counted meanwhile:
                        // its own record is on its way then.
                        let published = self.published.lock().unwrap();
                        if !published.contains_key(room.room_id()) {
                            checkpoint.remove(room.room_id());
                        }
                    }
                }
            })
            .await;
    }

    /// Restores one room's record; what was wrong with a record there that
    /// is not restored.
    async fn restore_room(
        &self,
        client: &Client,
        room: &Room,
        rules: &Arc<Rules>,
    ) -> Option<&'static str> {
        let checkpoint = self.checkpoint()?;
        let room_id = room.room_id();
        let record = match checkpoint::stored(client, room_id).await {
            Stored::Nothing => return None,
            Stored::Unreadable => {
                checkpoint.known(room_id);
                return Some("unreadable");
            }
            Stored::Record(record) => *record,
        };
        // From here the room has a record: a leave removes it.
        checkpoint.known(room_id);
        let Some(membership) = Membership::of(room).await else {
            return Some("no membership");
        };
        let (membership, same) = membership.follow(Some(&record.seen()));
        if !same {
            return Some("another membership");
        }
        let name = self.matcher.name(room).await;
        let own = self.matcher.name_in_room(room).await.is_some();
        let kind = RoomKind {
            direct: room.is_direct().await.unwrap_or(false),
            encrypted: room.encryption_state().is_encrypted(),
        };
        let Some(mut restored) = record.restore(Now {
            rules,
            policy: Policy::of(rules, room_id, name.as_deref(), own),
            name_known: self.matcher.global_name_known(),
            kind,
        }) else {
            return Some("other rules, name or kind");
        };
        restored.membership = membership;
        // What read the room is as the record had it: a receipt, an event
        // of the account's own or a read on the homeserver's list it did not
        // have is a read, and a record's estimate made since the read before
        // it holds the counts up as before the restart (`floor_of`).
        let reads = self
            .reads_last
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        restored.counting.reads = reads;
        restored.counting.estimated_at = if restored.estimate_current { reads } else { 0 };
        // Under the room's lock and what the syncs applied, as a count: a
        // count of this run, or a sync of it taken in, comes first.
        let memory = self.memory(room_id);
        let mut memory = memory.lock().await;
        let applied = client.hold_applied_sync().await;
        if applied.state.applied > 0
            || self.outdated(rules)
            || room.state() != RoomState::Joined
            || self.forgotten.lock().unwrap().contains(room_id)
        {
            return None;
        }
        *memory = Memory {
            basis: Some(Basis {
                rules: rules.clone(),
                name,
                kind: restored.counting.kind,
            }),
            membership: Some(restored.membership),
            name_unconfirmed: restored.name_unconfirmed,
            saved: restored
                .counting
                .entries
                .iter()
                .map(|counted| counted.id.clone())
                .collect(),
            frontier: restored.counting.frontier.clone(),
            placeholders: restored
                .counting
                .entries
                .iter()
                .map(|counted| (counted.id.clone(), counted.clone()))
                .collect(),
            reads,
            receipts_seen: restored.counting.receipts.iter().cloned().collect(),
            own_seen: restored.own_newest.iter().cloned().collect(),
            own_newest: restored.own_newest.clone(),
            ..Memory::default()
        };
        if self.published(room_id).is_some() {
            return None;
        }
        if !restored.server_read.is_empty() {
            self.server_read
                .lock()
                .unwrap()
                .entry(room_id.to_owned())
                .or_default()
                .extend(restored.server_read);
        }
        let server_read = self.server_read(room_id);
        memory.server_read_seen = server_read.len();
        let mut reads = self.own.of(room_id);
        let mut counted_here = false;
        loop {
            let mut counting = restored.counting.clone();
            // What the user read here is not in the record: not while it is
            // on its way (`count` writes none then), nor what this run
            // read. Neither is what a sync brought since, as one after a
            // push does. So the room is counted from the stores as well.
            // Where they hold the last sync of the run before in part, its
            // receipts are there before its events: that counts too little,
            // and never what is read.
            let mut reads_in = 0;
            if (counted_here || !reads.reads.is_empty() || self.marks.sending(room_id))
                && applied.state.settled()
                && let Some(counted) = self
                    .count_into(room, rules, &mut memory, &server_read, None)
                    .await
            {
                counting = Counting {
                    provisional: true,
                    marked_unread: counting.marked_unread,
                    ..counted
                };
                reads_in = memory.own_applied;
                counted_here = true;
            }
            #[cfg(test)]
            if let Some(before) = self.before_publishing.lock().unwrap().take() {
                before();
            }
            let mut published = self.published.lock().unwrap();
            // Left, or the rules changed, while it was counted.
            if published.contains_key(room_id)
                || self.outdated(rules)
                || self.forgotten.lock().unwrap().contains(room_id)
            {
                return None;
            }
            // Read here, or a read refused, since it was counted: again.
            let now = self.own.of(room_id);
            if applied.state.settled() && !now.same(&reads) {
                reads = now;
                continue;
            }
            // Those no count took in: the room shows as they left it.
            for read in now.reads.iter().filter(|read| read.id > reads_in) {
                counting.take_read(read);
            }
            // So with the user's mark as it is at this moment: one may have
            // been set, and taken by the homeserver, while the record was
            // read.
            if let Some(marked) = self.marks.of(room_id) {
                counting.marked_unread = Some(marked);
            } else if self.marks.marked_here(room_id) {
                // Taken, and the room's info has it: newer than the record.
                counting.marked_unread = None;
            }
            self.restored.lock().unwrap().insert(room_id.to_owned());
            published.insert(room_id.to_owned(), counting);
            break;
        }
        drop(applied);
        let _ = self.changed.send(room_id.to_owned());
        None
    }

    /// Follows the rules the account counts by.
    fn follow_rules(&self, rules: watch::Receiver<Arc<Rules>>) {
        *self.rules.lock().unwrap() = Some(rules);
    }

    /// Has the room counted again once every sync is applied whole: a count
    /// that found one applied in part published nothing, and the room may
    /// not be in the next sync. The SDK applies the one in part before the
    /// next (`Client::sync_applied`), without holding what the syncs
    /// applied, so it may have done so already: then at once.
    fn count_once_settled(&self, room: &Room) {
        let room_id = room.room_id();
        if self.published(room_id).is_none() {
            self.owed.lock().unwrap().insert(room_id.to_owned());
        }
        self.unsettled.lock().unwrap().insert(room_id.to_owned());
        if room.client().sync_applied().borrow().settled()
            && self.unsettled.lock().unwrap().remove(room_id)
        {
            let _ = self.again.send(room_id.to_owned());
        }
    }

    /// The rooms to count again now that every sync is applied whole
    /// (`count_once_settled`).
    fn take_unsettled(&self) -> Vec<OwnedRoomId> {
        std::mem::take(&mut *self.unsettled.lock().unwrap())
            .into_iter()
            .collect()
    }

    /// Whether the book keeps records (`strict`).
    fn strict(&self) -> bool {
        self.strict.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Whether the driver follows the rules the account counts by: it
    /// counts every room again when they change.
    fn follows_rules(&self) -> bool {
        self.rules.lock().unwrap().is_some()
    }

    /// Whether the account counts by other rules than these now.
    fn outdated(&self, rules: &Arc<Rules>) -> bool {
        self.rules
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|now| !Arc::ptr_eq(&now.borrow(), rules))
    }

    #[cfg(test)]
    async fn hold_here(&self) {
        let hold = self.hold.lock().unwrap().take();
        if let Some(hold) = hold {
            hold.reached.notify_one();
            hold.go.notified().await;
        }
    }

    /// Counts the room and publishes what it found.
    pub async fn count(&self, room: &Room, rules: &Arc<Rules>) -> Counting {
        tracing::trace!(target: "dirac::cost", "room counted");
        let kind_now = async || RoomKind {
            direct: room.is_direct().await.unwrap_or(false),
            encrypted: room.encryption_state().is_encrypted(),
        };
        if self.outdated(rules) {
            // By rules that have changed: worked out on the side, with
            // nothing kept or published, from whole syncs all the same.
            let applied = room.client().hold_applied_sync().await;
            if !applied.state.settled() || (applied.state.applied == 0 && self.strict()) {
                drop(applied);
                return Counting::pending(kind_now().await, rules);
            }
            let mut aside = Memory::default();
            let server_read = self.server_read(room.room_id());
            let counting = self
                .count_into(room, rules, &mut aside, &server_read, None)
                .await;
            drop(applied);
            return match counting {
                Some(counting) => counting,
                None => Counting::pending(kind_now().await, rules),
            };
        }
        let memory = self.memory(room.room_id());
        let mut memory = memory.lock().await;
        if self.forgotten.lock().unwrap().remove(room.room_id()) {
            *memory = Memory::default();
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
        // published. The SDK takes a sync's room infos and receipts in
        // before its event cache takes the events, and a count in between
        // would find the room read while its new messages are on their way.
        let applied = room.client().hold_applied_sync().await;
        if !applied.state.settled() {
            // A sync whose events the event cache missed in part: the room
            // infos are ahead of the events until the SDK gives them to it
            // again. What was published stays; nothing is said before.
            #[cfg(test)]
            self.skipped_unsettled
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            drop(applied);
            self.count_once_settled(room);
            return match self.published(room.room_id()) {
                Some(counting) => counting,
                None => Counting::pending(kind_now().await, rules),
            };
        }
        let room_id = room.room_id();
        let fresh = {
            let mut fresh = self.fresh.lock().unwrap();
            fresh.take();
            fresh.has(room_id)
        };
        if applied.state.applied == 0 && self.strict() {
            // No sync of this run is taken in yet: the stores may hold one
            // of the run before in part (the event cache and the record lag
            // behind the room infos when it ended between them). A room
            // shows its record until one is (`restore_room`), and a room
            // without one shows nothing yet.
            let (kept, ended) = {
                let mut published = self.published.lock().unwrap();
                match published.get_mut(room_id) {
                    Some(counting) if self.is_restored(room_id) => {
                        if Arc::ptr_eq(&counting.rules, rules) {
                            // Something came in that may read or remove its
                            // rows: the lists of them look again.
                            counting.checked += 1;
                            (Some(counting.clone()), false)
                        } else {
                            // The rules changed: the record no longer counts.
                            self.restored.lock().unwrap().remove(room_id);
                            published.remove(room_id);
                            (None, true)
                        }
                    }
                    _ => (None, false),
                }
            };
            if let Some(counting) = kept {
                let _ = self.changed.send(room_id.to_owned());
                return counting;
            }
            if ended {
                *memory = Memory::default();
                let _ = self.changed.send(room_id.to_owned());
            }
            drop(applied);
            return Counting::pending(kind_now().await, rules);
        }
        let server_read = self.server_read(room_id);
        for event in self.listed.take_opened(room_id) {
            let candidate = event
                .event_id()
                .and_then(|id| memory.candidates.get_mut(id));
            if let Some(candidate) = candidate {
                candidate.event = event;
            }
        }
        let rows = self.listed.take(room_id);
        let newly_listed = rows.is_some();
        let mut counted = self
            .count_into(room, rules, &mut memory, &server_read, rows)
            .await;
        // A read made here that was refused while the room was counted is
        // taken back at once: counted again, so that what it cleared is not
        // published with it gone.
        for _ in 0..2 {
            if counted.is_none() || self.own.of(room_id).refused <= memory.own_refused {
                break;
            }
            counted = self
                .count_into(room, rules, &mut memory, &server_read, None)
                .await;
        }
        let Some(mut counting) = counted else {
            // Nothing to count from (the event cache could not be opened):
            // what was published stays.
            drop(applied);
            return match self.published(room_id) {
                Some(counting) => counting,
                None => Counting::pending(kind_now().await, rules),
            };
        };
        counting.marked_unread = self.marks.of(room_id);
        if applied.state.applied == 0 {
            // Without records, counted from the stores before a sync of
            // this run is in, as before them: shown, but provisional.
            counting.provisional = true;
        }
        if self.forgotten.lock().unwrap().remove(room_id) {
            // Gone while it was counted.
            *memory = Memory::default();
            return counting;
        }
        if room.state() != RoomState::Joined {
            // Left meanwhile, after a count that waited for the memory as
            // well had seen it forgotten.
            *memory = Memory::default();
            self.published.lock().unwrap().remove(room_id);
            return counting;
        }
        let sealed = memory
            .candidates
            .values()
            .filter(|candidate| candidate.listed)
            .map(|candidate| is_sealed(&candidate.event))
            .reduce(|one, other| one || other);
        let to_ask = memory.page.take_to_ask();
        self.listed.counted(room_id, sealed, newly_listed, to_ask);
        #[cfg(test)]
        if self
            .forget_before_publishing
            .swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            self.forget(room_id);
        }
        let checkpoint = self.checkpoint();
        // Kept as the room's record only when whole: what the homeserver
        // counted is known, and a sync of this run brought the room. Until
        // then the record kept last stays as it is.
        let record = match (&checkpoint, &memory.membership) {
            (Some(_), Some(membership))
                if fresh
                    && !counting.pending
                    && !counting.provisional
                    // Not before the homeserver has the user's read and mark.
                    && !self.own.of(room_id).sending()
                    && !self.marks.sending(room_id) =>
            {
                let name = memory
                    .basis
                    .as_ref()
                    .and_then(|basis| basis.name.as_deref());
                let own = self.matcher.name_in_room(room).await.is_some();
                Some(Record::new(
                    &counting,
                    Stamp {
                        membership,
                        policy: Policy::of(rules, room_id, name, own),
                        server_read: &server_read,
                        receipts: &counting.receipts,
                        marked_unread: counting
                            .marked_unread
                            .unwrap_or_else(|| room.is_marked_unread()),
                        own_newest: memory.own_newest.as_ref(),
                    },
                ))
            }
            _ => None,
        };
        #[cfg(test)]
        if let Some(before) = self.before_publishing.lock().unwrap().take() {
            before();
        }
        let changed = {
            let mut published = self.published.lock().unwrap();
            // Forgotten since the check above: `forget` marks the room before
            // it clears what was published under this lock, so a count that
            // finds no mark here publishes before that clearing.
            if self.forgotten.lock().unwrap().remove(room_id) {
                drop(published);
                self.listed.forget(room_id);
                *memory = Memory::default();
                return counting;
            }
            // Counted by rules that have since changed: checked under the
            // lock the publication and its record are made under, so that
            // nothing by the old rules is published or kept after the
            // change has every room counted again.
            if self.outdated(rules) {
                return counting;
            }
            // Counted before a read made here that shows already: the count
            // that takes it in follows.
            if self.own.shown_after(room_id, memory.own_applied) {
                return counting;
            }
            // The marks as of now: one set since they were read above shows
            // already (`Book::show_mark`), and is not taken back here.
            counting.marked_unread = self.marks.of(room_id);
            #[cfg(test)]
            self.publications.lock().unwrap().push(counting.counts);
            let before = published.insert(room_id.to_owned(), counting.clone());
            // The room's own count from here: what a list guessed goes.
            self.guessed.lock().unwrap().remove(room_id);
            // From here the room shows this run's count: the record no more.
            self.restored.lock().unwrap().remove(room_id);
            if let (Some(checkpoint), Some(record)) = (checkpoint, record) {
                checkpoint.put(room_id, record);
            }
            before.is_none_or(|before| !before.same(&counting))
        };
        if changed {
            let _ = self.changed.send(room_id.to_owned());
        }
        drop(applied);
        counting
    }

    /// Counts the room into its memory, with what the homeserver's list of
    /// notifications newly has of it (`rows`).
    async fn count_into(
        &self,
        room: &Room,
        rules: &Arc<Rules>,
        memory: &mut Memory,
        server_read: &HashSet<OwnedEventId>,
        rows: Option<Rows>,
    ) -> Option<Counting> {
        let kind = RoomKind {
            direct: room.is_direct().await.unwrap_or(false),
            encrypted: room.encryption_state().is_encrypted(),
        };
        let (cache, _handles) = crate::util::room_event_cache(room).await?;
        let room_id = room.room_id();
        // Under the count's hold of the syncs applied: a notification told
        // before is judged on these syncs or older ones (`Book::stamp`).
        let told = self.told_of(room_id);
        match Membership::of(room).await {
            Some(membership) => {
                let (seen, same) = membership.follow(memory.membership.as_ref());
                if !same {
                    // Joined again, or nothing tells it was not: what was
                    // kept is of the membership before.
                    *memory = Memory::default();
                }
                memory.membership = Some(seen);
            }
            // Not known: nothing is kept as the room's record.
            None => memory.membership = None,
        }
        let name = self.matcher.name(room).await;
        let basis = Basis {
            rules: rules.clone(),
            name: name.clone(),
            kind,
        };
        // The record's unread messages counted by these rules: those not
        // found again count as it says only then.
        let same_basis = memory.basis.as_ref().is_some_and(|b| {
            b.same(&basis)
                // Restored before the account's own display name was known:
                // the record was made by the name the rules read now.
                || (memory.name_unconfirmed
                    && Arc::ptr_eq(&b.rules, &basis.rules)
                    && b.kind == basis.kind)
        });
        memory.name_unconfirmed = false;
        if !same_basis {
            // Counted by other rules: what was worked out from the edits
            // holds no more. The unread messages stay unread.
            memory.edit_memo.clear();
            memory.basis = Some(basis);
        }
        let me = Me {
            user_id: room.own_user_id(),
            display_name: name.as_deref(),
        };
        let user = room.own_user_id().as_str();
        let muted = rules.room(room_id.as_str()).is_some_and(|rule| rule.muted);
        let tally = Tally::new(rules, kind, me, room_id, &self.matcher, muted);

        let own = self.own.of(room_id);
        memory.follow_own(&own);
        // The homeserver has them unread: counted as such, whatever the
        // room's record said of them.
        let mut rows = rows;
        if let Some(rows) = &mut rows {
            for event in std::mem::take(&mut rows.unread) {
                let Some(id) = event.event_id().map(ToOwned::to_owned) else {
                    continue;
                };
                let root = peek(&event).as_ref().and_then(thread_root);
                memory.saved.remove(&id);
                let candidate = memory.candidates.entry(id).or_insert(Candidate {
                    event,
                    root,
                    revision: None,
                    listed: true,
                });
                candidate.listed = true;
            }
            for id in std::mem::take(&mut rows.read) {
                if memory.candidates.get(&id).is_some_and(|c| c.listed) {
                    memory.candidates.remove(&id);
                }
            }
        }
        let mut scan = scan(&cache, user).await;
        // What is kept here and was deleted, as a push or a fetch told:
        // nothing held names these.
        let client = room.client();
        let events = client.event_cache();
        let deleted =
            |id: &EventId| events.is_some_and(|events| events.is_known_deleted(room_id, id));
        scan.redacted.extend(
            memory
                .kept_ids()
                .filter(|id| deleted(id))
                .map(ToOwned::to_owned),
        );
        let scan = scan;
        let mut roots: HashSet<OwnedEventId> = scan.roots.clone();
        if let Some(threads) = self.threads_read.lock().unwrap().get(room_id) {
            roots.extend(threads.iter().cloned());
        }
        roots.extend(
            memory
                .candidates
                .values()
                .filter_map(|candidate| candidate.root.clone()),
        );
        roots.extend(
            memory
                .placeholders
                .values()
                .filter_map(|counted| counted.root.clone()),
        );
        let mut reads = Reads::load(room, &roots).await;
        reads.take_own(&own);
        let reads = reads;
        #[cfg(test)]
        self.hold_here().await;
        let mut walk = walk(&cache, user, &reads, &scan, &tally).await;
        if let Some(rows) = rows {
            memory.page.renew(rows, &reads.slots);
        }
        memory.page.answered(self.listed.take_answers(room_id));
        let reaches = match memory.candidates.values().any(|c| c.listed) {
            true => memory.page.reaches(&reads, &walk, &cache).await,
            false => Vec::new(),
        };
        let mut receipts = reads.slots.clone();
        if let Some(marker) = &reads.fully_read {
            receipts.insert(("m.fully_read".to_owned(), "main".to_owned(), marker.clone()));
        }
        // What read the room since the last count: a receipt or marker, an
        // event of the account's own or a read on the homeserver's list met
        // for the first time, or other rules or another name to count by.
        let mut read_since = memory.reads == 0 || !same_basis;
        for slot in &receipts {
            // A read made here was taken in as it was made: its receipt
            // coming back says nothing new.
            read_since |= memory.receipts_seen.insert(slot.clone()) && !own.made(slot);
        }
        if reads.latest > memory.receipt_ts {
            read_since |= memory.receipt_ts != 0 && !reads.slots.iter().any(|slot| own.made(slot));
            memory.receipt_ts = reads.latest;
        }
        let made: Vec<_> = own
            .reads
            .iter()
            .filter(|read| read.id > memory.own_applied)
            .collect();
        read_since |= !made.is_empty();
        if let Some(own) = &walk.own_newest {
            read_since |= memory.own_seen.insert(own.clone());
            memory.own_newest = Some(own.clone());
        }
        if server_read.len() > memory.server_read_seen {
            memory.server_read_seen = server_read.len();
            read_since = true;
        }
        let sliding = sliding_of(room);
        // The last read of the room's own timeline came back as its receipt.
        let came_back = own
            .reads
            .iter()
            .rfind(|read| read.scope == Scope::Main)
            .is_some_and(|read| reads.slots.iter().any(|(.., event)| *event == read.event));
        let waits_to_move = |uncounted: &Uncounted| {
            uncounted.main.is_none()
                || uncounted.all
                || uncounted.moves
                || uncounted.read != Counts::default()
                || !came_back
        };
        if let Some(uncounted) = &mut memory.uncounted
            && (uncounted.sliding != sliding || !waits_to_move(uncounted))
        {
            match own.sending() {
                true => uncounted.sliding = sliding,
                false => {
                    // The homeserver's count takes the reads made here in:
                    // nothing estimated before it holds it up.
                    memory.uncounted = None;
                    read_since = true;
                }
            }
        }
        if read_since {
            memory.reads = self
                .reads_last
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                + 1;
        }
        for read in made {
            memory.own_applied = read.id;
            if !read.effect.to_start {
                continue;
            }
            let uncounted = memory.uncounted.get_or_insert(Uncounted {
                sliding,
                all: false,
                main: None,
                moves: false,
                read: Counts::default(),
            });
            let mut counted = read
                .effect
                .read
                .iter()
                .filter_map(|id| memory.candidates.get(id))
                .filter_map(|c| Some(pushed(&c.event, &peek(&c.event)?)));
            match read.scope {
                Scope::All => uncounted.all = true,
                Scope::Main => {
                    if uncounted.main.is_none() {
                        uncounted.main = Some(memory.in_threads);
                        uncounted.read = Counts::default();
                    }
                    uncounted.moves |= counted.any(|counts| counts.notifications > 0);
                }
                Scope::Thread(_) => {
                    uncounted.read = counted.fold(uncounted.read, Counts::plus);
                }
            }
        }
        let given = match memory.uncounted {
            Some(Uncounted { all: true, .. }) => (0, 0),
            Some(Uncounted {
                main: Some(threads),
                read,
                ..
            }) => (0, threads.saturating_sub(read.mentions)),
            Some(Uncounted { read, .. }) => (
                sliding.0.saturating_sub(read.notifications),
                sliding.1.saturating_sub(read.mentions),
            ),
            None => sliding,
        };
        let mut server_read = server_read.clone();
        server_read.extend(own.messages().cloned());
        let server_read = &server_read;
        // A message of the room's record not held, against a receipt in its
        // scope that came after the record, on an event not held: nothing
        // places the two, and the record no longer justifies it. It is read,
        // as its row is (`Book::evidence`).
        let saved = memory.saved.clone();
        let frontier = memory.frontier.clone();
        let unplaceable = |id: &EventId, root: Option<&EventId>| {
            let Some(frontier) = &frontier else {
                return false;
            };
            if !saved.contains(id) {
                return false;
            }
            receipts.iter().any(|slot| {
                let (_, scope, event) = slot;
                let in_scope = scope.is_empty()
                    || match root {
                        Some(root) => scope == root.as_str(),
                        None => scope == "main",
                    };
                in_scope && !walk.at.contains_key(event) && !frontier.contains(slot)
            })
        };

        // The record's unread messages: those held were decided by the walk;
        // the others are looked up in the event cache (memory and store,
        // never the homeserver), and found, they count as any unread
        // message not held. One not found counts as the record says while
        // nothing reads it, until it is found.
        let mut unplaced: Vec<Counted> = Vec::new();
        let mut looked_up = 0;
        for (id, mut counted) in std::mem::take(&mut memory.placeholders) {
            let edit = counted.edit.is_some();
            let held = match (&counted.revision, edit) {
                (Some(revision), true) => walk.at.contains_key(revision),
                _ => walk.at.contains_key(&id),
            };
            if held || memory.candidates.contains_key(&id) || memory.intros.contains_key(&id) {
                continue;
            }
            if looked_up < PLACEHOLDER_LOOKUPS {
                looked_up += 1;
                if edit {
                    let found = match &counted.revision {
                        Some(revision) => cache.find_event(revision).await.ok().flatten(),
                        None => None,
                    };
                    let content = found
                        .as_ref()
                        .filter(|event| peek(event).is_some_and(|p| p.kind != "m.room.encrypted"))
                        .and_then(unread::full_content);
                    if let (Some(content), Some((author, _))) = (content, &counted.edit) {
                        counted.edit = Some((author.clone(), content));
                        memory.intros.insert(id, counted);
                        continue;
                    }
                } else if let Ok(Some(event)) = cache.find_event(&id).await {
                    let revision = match &counted.revision {
                        Some(revision) => cache.find_event(revision).await.ok().flatten(),
                        None => None,
                    };
                    memory.candidates.insert(
                        id,
                        Candidate {
                            event,
                            root: counted.root.clone(),
                            revision,
                            listed: false,
                        },
                    );
                    continue;
                }
            }
            unplaced.push(counted);
        }
        // Not found: dropped when read or redacted, or counted by other
        // rules than these, which only its event could tell.
        unplaced.retain(|counted| {
            let root = counted.root.as_deref();
            let ids = std::iter::once(&counted.id).chain(&counted.revision);
            let read = !same_basis
                || walk.all_read
                || unplaceable(&counted.id, root)
                || ids.clone().any(|id| {
                    reads.names(id, root) || scan.redacted.contains(id) || server_read.contains(id)
                })
                || match root {
                    Some(root) => walk.thread_read.contains(root),
                    None => {
                        walk.main_read
                            || reads.threads.contains_key(&counted.id)
                            || scan.own_replies.contains(&counted.id)
                    }
                };
            !read
        });
        memory.placeholders = unplaced
            .iter()
            .map(|counted| (counted.id.clone(), counted.clone()))
            .collect();

        // The candidates the walk met were decided by it; the others are
        // older than everything held.
        let around = walk.through();
        let mut ignored: HashMap<OwnedUserId, bool> = HashMap::new();
        let mut candidates: HashMap<OwnedEventId, Candidate> = HashMap::new();
        let mut held: Vec<(Counted, Held)> = Vec::new();
        let mut looked_up = 0;
        for (id, mut candidate) in std::mem::take(&mut memory.candidates) {
            if walk.at.contains_key(&id) {
                continue;
            }
            let root = candidate.root.as_deref();
            // Of a message only listed nothing says that it is older than
            // everything held: it may be in the hole between what is.
            let read = if candidate.listed {
                let ts = peek(&candidate.event).and_then(|p| p.origin_server_ts);
                around.reads(root)
                    || (memory.page).read(&reaches, &id, root, ts.unwrap_or_default())
            } else {
                walk.all_read
                    || match root {
                        Some(root) => walk.thread_read.contains(root),
                        None => walk.main_read,
                    }
            } || reads.names(&id, root)
                || (root.is_none()
                    && (reads.threads.contains_key(&id) || scan.own_replies.contains(&id)))
                || scan.redacted.contains(&id)
                || server_read.contains(&id)
                || unplaceable(&id, root);
            if read {
                continue;
            }
            if peek(&candidate.event).is_some_and(|p| p.kind == "m.room.encrypted")
                && looked_up < SEALED_LOOKUPS
            {
                // Decrypted since, maybe, while it was not held.
                looked_up += 1;
                if let Ok(Some(event)) = cache.find_event(&id).await {
                    candidate.event = event;
                }
            }
            let Some(mut peeked) = peek(&candidate.event) else {
                continue;
            };
            // A deleted edit does not stay with what is kept: what names it may
            // be unloaded or forgotten before the message is read.
            let gone = |id: &EventId| scan.redacted.contains(id) || deleted(id);
            let revision = candidate.revision.as_ref();
            if revision
                .and_then(|event| event.event_id())
                .is_some_and(gone)
            {
                candidate.revision = None;
            }
            if Revision::bundled(&peeked).is_some_and(|edit| gone(&edit.id))
                && let Ok(Some(event)) = cache.find_event(&id).await
                && let Some(without) = peek(&event)
            {
                candidate.event = event;
                peeked = without;
            }
            if peeked.unsigned.redacted_because.is_some() {
                continue;
            }
            if candidate.listed
                && let Some(sender) = candidate.event.sender()
            {
                let ignored = match ignored.get(&sender) {
                    Some(ignored) => *ignored,
                    None => {
                        let is = room.client().is_user_ignored(&sender).await;
                        ignored.insert(sender, is);
                        is
                    }
                };
                if ignored {
                    continue;
                }
            }
            if let Some(event) = scan.revision_events.get(&id) {
                candidate.revision = Some(event.clone());
            }
            let bundled = Revision::bundled(&peeked);
            let kept = candidate
                .revision
                .as_ref()
                .and_then(|event| Revision::of(event, &peek(event)?))
                .map(|(_, revision)| revision);
            let in_memory = scan.revisions.get(&id).into_iter().flatten();
            // One deleted since stands no more, whichever copy still has it.
            let standing =
                (in_memory.chain(&kept).chain(&bundled)).filter(|revision| !gone(&revision.id));
            let revision = latest_revision(&peeked, standing);
            let Tallied::Counts(counts) = tally.event(&candidate.event, &peeked, revision) else {
                continue;
            };
            let encrypted = peeked.kind == "m.room.encrypted";
            if candidate.listed {
                let ts = peeked.origin_server_ts.unwrap_or_default();
                memory.page.stays(root, ts);
            }
            let pushed = pushed(&candidate.event, &peeked);
            held.push((
                Counted {
                    id: id.clone(),
                    root: candidate.root.clone(),
                    ts: peeked.origin_server_ts.unwrap_or_default(),
                    counts,
                    revision: revision.map(|r| r.id.clone()),
                    edit: None,
                    unknown_author: false,
                    encrypted,
                    pushed,
                },
                Held {
                    root: candidate.root.clone(),
                    encrypted,
                    pushed,
                },
            ));
            candidates.insert(id, candidate);
        }
        for counted in unplaced.iter().filter(|counted| counted.edit.is_none()) {
            held.push((
                counted.clone(),
                Held {
                    root: counted.root.clone(),
                    encrypted: counted.encrypted,
                    pushed: counted.pushed,
                },
            ));
        }
        for found in std::mem::take(&mut walk.found) {
            if server_read.contains(&found.id) {
                continue;
            }
            held.push((
                Counted {
                    id: found.id.clone(),
                    root: found.root.clone(),
                    ts: found.ts,
                    counts: found.counts,
                    revision: found.revision,
                    edit: None,
                    unknown_author: false,
                    encrypted: found.encrypted,
                    pushed: found.pushed,
                },
                Held {
                    root: found.root.clone(),
                    encrypted: found.encrypted,
                    pushed: found.pushed,
                },
            ));
            candidates.insert(
                found.id.clone(),
                Candidate {
                    event: found.event,
                    root: found.root,
                    revision: scan.revision_events.get(&found.id).cloned(),
                    listed: false,
                },
            );
        }
        memory.candidates = candidates;

        // Edits of read messages: their own event decides whether they are
        // read. Those no longer held are judged again with the message and
        // its edits as they are now (the message may have come in since).
        let mut edits = std::mem::take(&mut walk.edits);
        let mut edit_ids: HashSet<OwnedEventId> =
            edits.iter().map(|edit| edit.id().to_owned()).collect();
        // The senders of messages not held, as earlier counts knew them.
        let authors: HashMap<OwnedEventId, String> = memory
            .intros
            .values()
            .filter(|intro| !intro.unknown_author)
            .filter_map(|intro| Some((intro.id.clone(), intro.edit.as_ref()?.0.clone())))
            .collect();
        for intro in std::mem::take(&mut memory.intros).into_values() {
            let Some(edit_id) = intro.revision.clone() else {
                continue;
            };
            if walk.at.contains_key(&edit_id) || !edit_ids.insert(edit_id.clone()) {
                continue;
            }
            let read = walk.all_read
                || walk.main_read
                || reads.names(&edit_id, None)
                || server_read.contains(&edit_id)
                || server_read.contains(&intro.id)
                || scan.redacted.contains(&edit_id)
                || scan.redacted.contains(&intro.id)
                || unplaceable(&intro.id, None);
            if !read && let Some(edit) = Edit::kept(&intro) {
                edits.push(edit);
            }
        }
        let unread_ids: HashSet<OwnedEventId> =
            held.iter().map(|(counted, _)| counted.id.clone()).collect();
        let redacted = {
            let mut redacted: Vec<&OwnedEventId> = scan.redacted.iter().collect();
            redacted.sort();
            let mut hasher = DefaultHasher::new();
            redacted.hash(&mut hasher);
            hasher.finish()
        };
        if memory.memo_redacted != redacted {
            memory.edit_memo.clear();
            memory.memo_redacted = redacted;
        }
        let mut edited = Vec::new();
        tally
            .edits_of_read(
                &cache,
                edits,
                &unread_ids,
                &authors,
                &mut edited,
                &mut memory.edit_memo,
            )
            .await;
        edited.retain(|intro| !server_read.contains(&intro.id));
        memory.intros = edited
            .iter()
            .map(|intro| (intro.id.clone(), intro.clone()))
            .collect();
        // What of the record no event held has decided yet.
        let still_saved: HashSet<OwnedEventId> = memory
            .saved
            .iter()
            .filter(|id| {
                memory.placeholders.contains_key(*id)
                    || memory
                        .candidates
                        .get(*id)
                        .is_some_and(|_| !walk.at.contains_key(*id))
                    || memory.intros.get(*id).is_some_and(|intro| {
                        intro
                            .revision
                            .as_ref()
                            .is_none_or(|revision| !walk.at.contains_key(revision))
                    })
            })
            .cloned()
            .collect();
        memory.saved = still_saved;

        // Where the history of each scope is held back to where it was read.
        let through = walk.through();
        let main_covered = through.main || walk.reaches_start();
        let complete = through.all || walk.reaches_start();
        let sealed_main = held.iter().any(|(_, h)| h.encrypted && h.root.is_none());
        let needs = !complete || held.iter().any(|(_, h)| h.encrypted);
        let main_given = !walk.marker_newest;
        let main_applies = main_given && (!main_covered || sealed_main);

        let mut estimated_at = memory.reads;
        let mut unknown = Unknown::default();
        memory.in_threads = 0;
        if needs {
            estimated_at = match memory.estimated {
                Some((same, at)) if same == given => at,
                _ => {
                    memory.estimated = Some((given, memory.reads));
                    memory.reads
                }
            };
            // At least the sealed messages held, as the push rules have them:
            // Synapse's sync counts nothing.
            let sealed = held
                .iter()
                .filter(|(_, h)| h.encrypted)
                .fold(Counts::default(), |sum, (_, h)| sum.plus(h.pushed));
            unknown = Unknown {
                total: sealed.notifications,
                highlight: sealed.mentions,
            };
            if main_applies {
                // What the homeserver counted of the unread messages held:
                // all of them with their content known, threads too, as it
                // gives one count for the room.
                let known = held
                    .iter()
                    .filter(|(_, h)| !h.encrypted)
                    .fold(Counts::default(), |sum, (_, h)| sum.plus(h.pushed));
                unknown = Unknown {
                    total: (given.0.saturating_sub(known.notifications)).max(unknown.total),
                    highlight: (given.1.saturating_sub(known.mentions)).max(unknown.highlight),
                };
            }
            if !complete && walk.rest_in_threads() {
                let of = |main: bool| -> u32 {
                    let held = held.iter().map(|(_, h)| h);
                    held.filter(|h| !h.encrypted && h.root.is_none() == main)
                        .map(|h| h.pushed.mentions)
                        .sum()
                };
                memory.in_threads = match memory.uncounted {
                    Some(Uncounted { main: Some(_), .. }) => given.1,
                    _ => given.1.saturating_sub(of(true) + walk.not_ours),
                };
                if !main_applies {
                    // Mentions in threads that are not held.
                    let highlight = memory.in_threads.saturating_sub(of(false));
                    unknown.highlight = unknown.highlight.max(highlight);
                    unknown.total = unknown.total.max(unknown.highlight);
                }
            }
        }

        // Lowered only on proof: the homeserver's list, for the room as it is
        // now, accounting for every highlight nothing held explains. Nothing
        // waits for it.
        let mut attributed_blocked = 0u32;
        if rules.has_blocked_mentions() && unknown.highlight > 0 {
            // Where the run of events held since the last gap starts: new
            // with a gap, the room unloaded or the first event held, and
            // with none of the messages after it.
            let run_start = walk
                .at
                .iter()
                .filter(|(_, at)| walk.hole.as_ref().is_none_or(|hole| **at < hole.at))
                .max_by_key(|(_, at)| **at)
                .map(|(id, _)| id);
            // The state an answer is for: what reads the room, how many
            // highlights nothing held explains, and the last gap. A message
            // that is no highlight changes none of it.
            let key = {
                let mut hasher = DefaultHasher::new();
                let mut read_there: Vec<&OwnedEventId> = server_read.iter().collect();
                read_there.sort();
                (
                    &receipts,
                    memory.reads,
                    read_there,
                    run_start,
                    unknown.highlight,
                )
                    .hash(&mut hasher);
                hasher.finish()
            };
            if let Some(entries) = self.highlights.attribution(room_id, key) {
                // What the counts already take in: every event held, the
                // walk's and the ones kept from before it, and the removed.
                // One still sealed is not in them.
                let mut held_all: HashSet<OwnedEventId> = walk.at.keys().cloned().collect();
                held_all.extend(held.iter().map(|(counted, _)| counted.id.clone()));
                held_all.extend(scan.redacted.iter().cloned());
                let listed = entries.iter().map(|entry| &entry.event_id);
                held_all.extend(listed.filter(|id| deleted(id)).cloned());
                let held_sealed: HashSet<OwnedEventId> = held
                    .iter()
                    .filter(|(_, h)| h.encrypted)
                    .map(|(c, _)| c.id.clone())
                    .collect();
                let read: HashSet<OwnedEventId> = entries
                    .iter()
                    .filter(|entry| {
                        server_read.contains(&entry.event_id)
                            || reads.names(&entry.event_id, entry.root.as_deref())
                    })
                    .map(|entry| entry.event_id.clone())
                    .collect();
                let context = AttributionContext {
                    rules,
                    read: &read,
                    held_all: &held_all,
                    held_sealed: &held_sealed,
                };
                if let Some(blocked) = proven_blocked(&entries, unknown.highlight, &context) {
                    unknown.highlight -= blocked;
                    attributed_blocked = blocked;
                }
            }
        } else {
            self.highlights.cancel(room_id);
        }

        let mut entries: Vec<Counted> = held.into_iter().map(|(counted, _)| counted).collect();
        entries.extend(edited);
        let edited_ids: HashSet<OwnedEventId> =
            entries.iter().map(|entry| entry.id.clone()).collect();
        entries.extend(
            unplaced
                .into_iter()
                .filter(|counted| counted.edit.is_some() && !edited_ids.contains(&counted.id)),
        );
        entries.sort_by(|a, b| (a.ts, &a.id).cmp(&(b.ts, &b.id)));
        let mut unread_threads: Vec<OwnedEventId> = Vec::new();
        for root in entries.iter().filter_map(|entry| entry.root.as_ref()) {
            if !unread_threads.contains(root) {
                unread_threads.push(root.clone());
            }
        }
        let counts = entries
            .iter()
            .fold(Counts::default(), |sum, entry| sum.plus(entry.counts));
        let server = ServerUnread {
            notifications: Some(given.0),
            highlights: Some(given.1),
        };
        // A count is this run's own only when it uses nothing of the record:
        // no message of it that no event held decided.
        let provisional = !memory.saved.is_empty();
        if !provisional {
            memory.frontier = None;
        }
        let mut counting = Counting {
            counts,
            kind,
            entries: Arc::new(entries),
            pending: false,
            unknown,
            server,
            latest_unread: walk.latest_unread.unwrap_or(false),
            unread_threads: Arc::new(unread_threads),
            through,
            rules: rules.clone(),
            provisional,
            marked_unread: None,
            checked: 0,
            receipts: Arc::new(receipts),
            frontier: if provisional {
                memory.frontier.clone()
            } else {
                None
            },
            told,
            reads: memory.reads,
            estimated_at,
            whole: !needs,
            main_whole: !main_applies,
            floor: None,
            attributed_blocked,
        };
        // Never below what was shown, unless something read the room or
        // unread messages left it: under the room's memory lock, so the count
        // published last is the one before this.
        counting.floor = floor_of(
            self.published(room_id).as_ref(),
            &counting,
            room_id.as_str(),
        );
        tracing::debug!(
            target: "dirac::unread",
            %room_id,
            held = counting.entries.len(),
            needs,
            given = ?given,
            unknown = ?(counting.unknown.total, counting.unknown.highlight),
            start = walk.start,
            main_read = walk.main_read,
            all_read = walk.all_read,
            floor = counting.floor.is_some(),
            "counted"
        );
        Some(counting)
    }
}

impl Counting {
    /// The threads the user has read with the room by marking it as read:
    /// each with something unread, since a reply marks the room also where
    /// it notifies nobody.
    pub fn threads_to_read(&self) -> Threads<'_> {
        match self.provisional {
            true => Threads::Held,
            false => Threads::Unread(&self.unread_threads),
        }
    }

    /// A room with nothing to go by yet.
    fn pending(kind: RoomKind, rules: &Arc<Rules>) -> Counting {
        Counting {
            counts: Counts::default(),
            kind,
            entries: Arc::default(),
            pending: true,
            unknown: Unknown::default(),
            server: ServerUnread::default(),
            latest_unread: false,
            unread_threads: Arc::default(),
            through: Through::default(),
            rules: rules.clone(),
            provisional: true,
            marked_unread: None,
            checked: 0,
            receipts: Arc::default(),
            frontier: None,
            told: 0,
            reads: 0,
            estimated_at: 0,
            whole: false,
            main_whole: false,
            floor: None,
            attributed_blocked: 0,
        }
    }

    /// Takes a read made here out of what was counted before it; whether it
    /// may have changed anything. A read of all of it up to the newest event
    /// held leaves nothing counted, nothing estimated, nothing that
    /// notifies. Otherwise the messages it read go, and with them, where
    /// everything older is read too (`Effect::to_start`), what is estimated
    /// of the messages not held. What it did not read stays as it is.
    fn take_read(&mut self, read: &own::OwnRead) -> bool {
        let effect = &read.effect;
        if effect.newest && read.scope == Scope::All {
            self.counts = Counts::default();
            self.entries = Arc::default();
            self.unknown = Unknown::default();
            self.latest_unread = false;
            self.unread_threads = Arc::default();
            self.floor = None;
            return true;
        }
        let reads = |entry: &Counted| {
            read.scope.has(entry.root.as_deref())
                && effect.read.contains(match (&entry.edit, &entry.revision) {
                    (Some(_), Some(revision)) => revision,
                    _ => &entry.id,
                })
        };
        let estimated = self.unknown != Unknown::default();
        let unknown = effect.to_start
            && match &read.scope {
                Scope::All => estimated,
                // With the timeline counted one by one, what is estimated is
                // the threads'.
                Scope::Main => estimated && !self.main_whole,
                // Not told apart from the rest here.
                Scope::Thread(_) => false,
            };
        let latest = effect.newest && read.scope.has(None) && self.latest_unread;
        if !unknown && !latest && !self.entries.iter().any(reads) {
            return false;
        }
        let left = self.entries.iter().filter(|entry| !reads(entry));
        let entries: Vec<Counted> = left.cloned().collect();
        self.counts = entries
            .iter()
            .fold(Counts::default(), |sum, entry| sum.plus(entry.counts));
        if read.scope.has(None) {
            self.latest_unread &=
                !effect.newest && entries.iter().any(|entry| entry.root.is_none());
        }
        self.entries = Arc::new(entries);
        if unknown {
            self.unknown = Unknown::default();
        }
        // What was shown before the read is no floor for what is left: the
        // count that takes the read in has none either.
        self.floor = None;
        true
    }

    /// Whether it says the same as `other` to every consumer.
    fn same(&self, other: &Counting) -> bool {
        self.counts == other.counts
            && self.unknown == other.unknown
            && self.kind == other.kind
            && self.server == other.server
            && self.entries == other.entries
            && self.latest_unread == other.latest_unread
            && self.pending == other.pending
            && self.unread_threads == other.unread_threads
            && self.through == other.through
            && self.provisional == other.provisional
            && self.marked_unread == other.marked_unread
            && self.checked == other.checked
            && self.frontier == other.frontier
            && self.reads == other.reads
            && self.estimated_at == other.estimated_at
            && self.whole == other.whole
            && self.main_whole == other.main_whole
            && self.floor == other.floor
            && self.attributed_blocked == other.attributed_blocked
    }

    /// Whether the homeserver's list of notifications may list this message
    /// (`event_id`, a reply in `root` or not) as unread: it is counted
    /// unread here, or, not held here (`held`), no receipt held reads it.
    pub fn may_be_unread(&self, event_id: &EventId, root: Option<&EventId>, held: bool) -> bool {
        let listed = self
            .entries
            .iter()
            .any(|entry| entry.id == event_id || entry.revision.as_deref() == Some(event_id));
        listed || (!held && !self.through.reads(root))
    }
}

/// The event of the room's fully-read marker.
pub(super) async fn fully_read(room: &Room) -> Option<OwnedEventId> {
    use matrix_sdk::ruma::events::fully_read::FullyReadEventContent;
    match room.account_data_static::<FullyReadEventContent>().await {
        Ok(Some(raw)) => raw.deserialize().ok().map(|event| event.content.event_id),
        _ => None,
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
pub(super) async fn syncs_settled(client: &Client) {
    let mut applied = client.sync_applied();
    let _ = applied.wait_for(|state| state.settled()).await;
}

/// How many rooms are counted at once.
const COUNTS_AT_ONCE: usize = 4;

/// Counts every room once the room list has loaded, and again whenever
/// something that may change its unread state comes in, for as long as the
/// account runs. `updates` is subscribed to before the sync starts, so that
/// no sync is missed.
pub(super) async fn book_task(active: Arc<Active>, updates: broadcast::Receiver<Arc<RoomUpdates>>) {
    use matrix_sdk_ui::room_list_service::RoomListLoadingState;
    let mut loading = active.room_list.loading_state();
    let front = active.clone();
    let loaded = async move {
        while !matches!(loading.get(), RoomListLoadingState::Loaded { .. }) {
            if loading.next().await.is_none() {
                break;
            }
        }
        // Counting every room is work for the open app, not for a sync that
        // runs briefly in the background of a process a push started.
        front.until_in_front().await;
    };
    let driver = Driver {
        client: active.client.clone(),
        book: active.book.clone(),
        user_id: active.user_id.clone(),
        rules: active.unread_rules.subscribe(),
    };
    let listed = active.clone();
    let whole_list = move || {
        let active = listed.clone();
        async move { active.whole_list().await }
    };
    drive(
        driver,
        updates,
        move |updates| unread::forget_renamed(&active, updates),
        loaded,
        whole_list,
    )
    .await;
}

/// What `drive` counts with.
pub(super) struct Driver {
    pub client: Client,
    pub book: Arc<Book>,
    pub user_id: OwnedUserId,
    pub rules: watch::Receiver<Arc<Rules>>,
}

/// `book_task`'s loop; `on_sync` sees each sync first. Every room is
/// counted once `loaded` is done and every sync taken in so far is applied,
/// and the rooms things happen in after that; before, a list shows what the
/// SDK counts (`Book::shown`), a consumer that asks for a room counts it,
/// and only rooms counted so are kept current.
pub(super) async fn drive<F>(
    driver: Driver,
    updates: broadcast::Receiver<Arc<RoomUpdates>>,
    on_sync: impl Fn(&RoomUpdates) + SendOutsideWasm + SyncOutsideWasm + 'static,
    loaded: impl std::future::Future<Output = ()> + SendOutsideWasm + 'static,
    whole_list: impl Fn() -> F,
) where
    F: std::future::Future<Output = ()>,
{
    let Driver {
        client,
        book,
        user_id,
        rules: rules_rx,
    } = driver;
    // The syncs: the rooms whose events, state, account data, own receipts
    // or sliding sync counts changed. The SDK takes in a sync before it
    // sends it here, so a count started now sees it.
    let syncing = Arc::new((client.clone(), book.clone(), user_id.clone(), on_sync));
    let synced = stream::unfold(
        (updates, HashMap::<OwnedRoomId, (u32, u32)>::new()),
        move |(mut rx, mut sliding)| {
            let syncing = syncing.clone();
            async move {
                let (client, book, user_id, on_sync) = &*syncing;
                let wakes = match rx.recv().await {
                    Ok(updates) => {
                        on_sync(&updates);
                        book.listed.synced(&updates, user_id, now_ms());
                        let mut wakes = Vec::new();
                        for (room_id, update) in &updates.joined {
                            let Some(room) = client.get_room(room_id) else {
                                continue;
                            };
                            book.note_threads_read(room_id, update, user_id);
                            let now = sliding_of(&room);
                            let moved = sliding.insert(room_id.clone(), now) != Some(now);
                            let marked = book.note_mark(room_id, update);
                            if moved || marked || unread::may_change_counts(update, user_id) {
                                wakes.push(Wake::Room(room_id.clone()));
                            }
                        }
                        for room_id in updates.left.keys() {
                            sliding.remove(room_id);
                            book.forget(room_id);
                        }
                        wakes
                    }
                    Err(RecvError::Lagged(_)) => {
                        tracing::debug!(target: "dirac_core::reads_trace", "sync updates lagged");
                        book.marks.missed(|room_id| {
                            client.get_room(room_id).map(|room| room.is_marked_unread())
                        });
                        // The names may have changed in what was missed.
                        book.matcher.forget_names();
                        vec![Wake::All]
                    }
                    Err(RecvError::Closed) => return None,
                };
                Some((stream::iter(wakes), (rx, sliding)))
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
    // A room is to be counted again.
    let received = |rx: broadcast::Receiver<OwnedRoomId>| {
        stream::unfold(rx, |mut rx| async move {
            match rx.recv().await {
                Ok(room_id) => Some((Wake::Room(room_id), rx)),
                Err(RecvError::Lagged(_)) => Some((Wake::All, rx)),
                Err(RecvError::Closed) => None,
            }
        })
    };
    // Every sync applied whole again, after one applied in part: the rooms
    // whose count it stopped are counted now (`Book::count_once_settled`).
    let recovered = stream::unfold(
        (client.sync_applied(), book.clone()),
        |(mut rx, book)| async move {
            loop {
                rx.changed().await.ok()?;
                if !rx.borrow_and_update().settled() {
                    continue;
                }
                let rooms = book.take_unsettled();
                if !rooms.is_empty() {
                    let wakes = stream::iter(rooms.into_iter().map(Wake::Room));
                    return Some((wakes, (rx, book)));
                }
            }
        },
    )
    .flatten();
    let attributed = received(book.highlights.arrived());
    let listed = received(book.listed.arrived());
    let again = received(book.again.subscribe());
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
    // Every room once the room list has loaded and a sync of this run is
    // taken in whole: a room the store brought back that no sync touches is
    // counted too, and the rooms still shown as their records say count
    // from what the device holds from then on. Before, the stores may hold
    // a sync of the run before in part (`Book::count`).
    let (opened_tx, opened) = watch::channel(false);
    let settle = {
        let client = client.clone();
        // Without records, the rooms count from the stores at once, as they
        // did before them (`Book::strict`).
        let strict = book.strict();
        async move {
            loaded.await;
            let mut applied = client.sync_applied();
            let _ = applied
                .wait_for(|state| (state.applied > 0 || !strict) && state.settled())
                .await;
            let _ = opened_tx.send(true);
            Wake::All
        }
    };
    let wakes: Vec<BoxStream<Wake>> = vec![
        boxed(stream::once(settle)),
        boxed(synced),
        boxed(recovered),
        boxed(notable),
        boxed(events),
        boxed(attributed),
        boxed(listed),
        boxed(again),
        boxed(rules),
        boxed(renamed),
    ];
    let wakes = stream::select_all(wakes);
    book.follow_rules(rules_rx.clone());
    let counting = async {
        futures_util::pin_mut!(wakes);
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
            if !*opened.borrow() {
                // Before the room list has loaded, only rooms a consumer
                // asked for are kept current, and those whose first count
                // a sync applied in part stopped are counted.
                rooms.retain(|room_id| {
                    let owed = book.owed.lock().unwrap().remove(room_id);
                    owed || book.published(room_id).is_some()
                });
                all = false;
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
                                // A count that fails ends only itself: the
                                // room starts over at its next one.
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
    };
    let mut ready = opened.clone();
    let listing = book.listed.run(
        &client,
        async move {
            let _ = ready.wait_for(|opened| *opened).await;
        },
        whole_list,
    );
    let opening = (book.listed).follow_keys(&client, |room_id| book.sealed_listed(room_id));
    let placing = book.listed.follow_receipts(&client);
    let highlighting =
        futures_util::future::join4(book.highlights.run(&client), listing, opening, placing);
    let checkpoint = book.checkpoint();
    let keeping = async move {
        match checkpoint {
            Some(checkpoint) => checkpoint.run().await,
            None => std::future::pending().await,
        }
    };
    futures_util::pin_mut!(counting, highlighting, keeping);
    futures_util::future::select(
        counting,
        futures_util::future::select(highlighting, keeping),
    )
    .await;
}

/// What a count shows after the room's rules: what the events give, and on
/// top of that what is unknown, as v1.9.3 added it (`with_unknown`); never
/// less than its floor.
pub(crate) fn shown(
    rules: &Rules,
    room_id: &str,
    counting: &Counting,
    marked_unread: bool,
) -> unread::Shown {
    let mut shown = shown_of(
        rules,
        room_id,
        counting.kind,
        counting.counts,
        counting.unknown,
        marked_unread,
    );
    if let Some(floor) = counting.floor
        && !shown.muted
    {
        shown.notifications = shown.notifications.max(floor.notifications);
        shown.mentions = shown.mentions.max(floor.mentions);
        shown.local &= shown.mentions == 0;
    }
    shown
}

/// What counts and an unknown part show after the room's rules.
fn shown_of(
    rules: &Rules,
    room_id: &str,
    kind: RoomKind,
    counts: Counts,
    unknown: Unknown,
    marked_unread: bool,
) -> unread::Shown {
    let shown = unread::apply(rules, room_id, kind, counts, marked_unread);
    with_unknown(
        shown,
        unknown,
        level_of(rules, room_id, kind),
        kind.direct,
        specials_shown(rules, room_id),
    )
}

/// How many of the unread messages are still sealed: the homeserver's count
/// takes them in, so they count once, in what is unknown (`as_unread`).
fn sealed<'a>(entries: impl IntoIterator<Item = &'a Counted>) -> u32 {
    entries
        .into_iter()
        .filter(|counted| counted.encrypted && counted.edit.is_none())
        .map(|counted| counted.counts.messages)
        .sum()
}

/// What counts, their sealed messages and an unknown part show, before the
/// manual mark and any floor.
fn figures_of(
    rules: &Rules,
    room_id: &str,
    kind: RoomKind,
    counts: Counts,
    sealed: u32,
    unknown: Unknown,
) -> Figures {
    let shown = shown_of(rules, room_id, kind, counts, unknown, false);
    Figures {
        messages: counts
            .messages
            .saturating_sub(sealed)
            .saturating_add(sealed.max(unknown.total)),
        notifications: shown.notifications,
        mentions: shown.mentions,
    }
}

/// The floor of `counting`, a new count of the room, after `before`, the
/// one published last: what `before` showed, less what the messages that
/// left the count (or count differently now) gave it. None when something
/// read the room in between (`Counting::reads`), when the rules or the kind
/// of room changed, when the room is counted whole (`Counting::whole`:
/// that replaces any estimate), or when it shows that much anyway.
///
/// This is what keeps a count from going back down when nothing was read:
/// the part of it that is not held is the homeserver's count, or the last
/// one, less what the messages held account for, and those change as the
/// room is unloaded, paged back or filled; the floor keeps them counted
/// until something reads the room.
/// Only an estimate made since the last read holds anything up: the
/// homeserver's counts stand for a while after a read, and may count what it
/// read. And none of the room's own timeline does once that is counted one
/// by one (`Counting::main_whole`), as it is as soon as the event a receipt
/// names is held: a receipt can be known long before its event is.
fn floor_of(before: Option<&Counting>, counting: &Counting, room_id: &str) -> Option<Figures> {
    let before = before?;
    if before.reads == 0
        || before.reads != counting.reads
        || !Arc::ptr_eq(&before.rules, &counting.rules)
        || before.kind != counting.kind
        || counting.whole
    {
        return None;
    }
    let rules = &counting.rules;
    let kind = counting.kind;
    let figures = |counts: Counts, sealed: u32, unknown: Unknown| {
        figures_of(rules, room_id, kind, counts, sealed, unknown)
    };
    // An estimate made before the last read may count what it read: it
    // holds nothing up. Neither does one of a timeline now counted whole.
    let unknown = if before.estimated_at != before.reads || counting.main_whole {
        Unknown::default()
    } else {
        before.unknown
    };
    let was = figures(before.counts, sealed(before.entries.iter()), unknown);
    // Highlights the homeserver's list said since are a blocked person's
    // leave the floor; the rest of it stands.
    let newly_blocked = counting
        .attributed_blocked
        .saturating_sub(before.attributed_blocked);
    // So do those a blocked person's mention loaded since stands for (paged
    // back: its push action a highlight, and no mention here), as far as
    // the unexplained highlights went down; one that came new takes none.
    let replaced = if rules.has_blocked_mentions() {
        let held_before: HashSet<&OwnedEventId> = before.entries.iter().map(|e| &e.id).collect();
        let loaded: u32 = counting
            .entries
            .iter()
            .filter(|entry| !held_before.contains(&entry.id))
            .map(|entry| entry.pushed.mentions.saturating_sub(entry.counts.mentions))
            .sum();
        loaded.min(
            before
                .unknown
                .highlight
                .saturating_sub(counting.unknown.highlight),
        )
    } else {
        0
    };
    // A floor from before the room's own timeline was counted one by one may
    // hold up an estimate of it.
    let floor = before
        .floor
        .filter(|_| before.main_whole || !counting.main_whole);
    let shown = floor.map_or(was, |floor| floor.max(was));
    // The messages of `before` the new count no longer has as they were.
    let mut now: HashMap<&OwnedEventId, Vec<&Counted>> = HashMap::new();
    for entry in counting.entries.iter() {
        now.entry(&entry.id).or_default().push(entry);
    }
    let left: Vec<&Counted> = before
        .entries
        .iter()
        .filter(|entry| now.get(&entry.id).is_none_or(|same| !same.contains(entry)))
        .collect();
    let left_counts = left
        .iter()
        .fold(Counts::default(), |sum, entry| sum.plus(entry.counts));
    // A sealed message counted in what is unknown.
    let left_sealed = left
        .iter()
        .filter(|entry| entry.encrypted)
        .fold(Counts::default(), |sum, entry| sum.plus(entry.pushed));
    let unknown_kept = Unknown {
        total: unknown.total.saturating_sub(left_sealed.notifications),
        highlight: unknown
            .highlight
            .saturating_sub(newly_blocked.saturating_add(replaced))
            .saturating_sub(left_sealed.mentions),
    };
    let kept = figures(
        Counts {
            messages: before.counts.messages.saturating_sub(left_counts.messages),
            notifications: before
                .counts
                .notifications
                .saturating_sub(left_counts.notifications),
            mentions: before.counts.mentions.saturating_sub(left_counts.mentions),
        },
        sealed(before.entries.iter()).saturating_sub(sealed(left.iter().copied())),
        unknown_kept,
    );
    let floor = shown.minus(was.minus(kept));
    let new = figures(
        counting.counts,
        sealed(counting.entries.iter()),
        counting.unknown,
    );
    floor.above(new).then_some(floor)
}

/// The unread state of a room as the protocol carries it, from a count.
pub(crate) fn as_unread(rules: &Rules, room: &Room, counting: &Counting) -> Unread {
    // A record says it as it was when the record was made: the room's info
    // may hold a sync in part from the run before.
    let marked_unread = counting
        .marked_unread
        .unwrap_or_else(|| room.is_marked_unread());
    let shown = shown(rules, room.room_id().as_str(), counting, marked_unread);
    // Which messages count, how they read, and how the room's rules show
    // them (a change of the room's level turns a row into a highlight), and
    // what the receipts read of what is not held: what the list of them
    // shows, the homeserver's rows included.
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
    (
        counting.unknown,
        &counting.through,
        counting.checked,
        rules.blocked_hash(),
    )
        .hash(&mut hasher);
    // A message not decrypted yet is among what the homeserver counted, and
    // so in what is unknown: it counts once, there, as in v1.9.3, and on its
    // own only where the homeserver's count does not cover it.
    let sealed = sealed(counting.entries.iter());
    // v1.9.3's dot: something counted, something unread by the rules
    // (every message is, at whatever level, and one still sealed), or the
    // newest message of the room's own timeline unread; the manual mark
    // aside.
    let bare = match marked_unread {
        true => self::shown(rules, room.room_id().as_str(), counting, false),
        false => shown,
    };
    let activity = !bare.muted
        && (bare.notifications > 0
            || bare.mentions > 0
            || counting.counts.messages > 0
            || counting.latest_unread);
    Unread {
        listed: hasher.finish() as u32,
        messages: counting
            .counts
            .messages
            .saturating_sub(sealed)
            .saturating_add(sealed.max(counting.unknown.total))
            .max(counting.floor.map_or(0, |floor| floor.messages)),
        notifications: shown.notifications,
        mentions: shown.mentions,
        muted: shown.muted,
        local: shown.local,
        server: counting.server,
        marked_unread,
        dot: !shown.muted && (activity || marked_unread),
        activity,
        provisional: counting.provisional,
        // Only a joined room is counted.
        uncounted: counting.pending && room.state() == RoomState::Joined,
        told: (counting.told > 0).then_some(counting.told),
    }
}

#[cfg(test)]
#[path = "ledger/tests/many_rooms.rs"]
mod many_rooms;
#[cfg(test)]
mod tests;
