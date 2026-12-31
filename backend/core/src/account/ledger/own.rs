//! The reads the user makes on this device, as the counts take them.
//!
//! A read clears what it reads at once: before the homeserver has taken it,
//! before its receipt comes back with a sync, and whatever the homeserver
//! counted so far. The counts take it as a receipt at its event from the
//! moment the user makes it (`Book::read_here`): the messages counted up to
//! there are read, and nothing estimated of what is before them stays. The
//! homeserver's count stands for the room again once it moved after the
//! homeserver had taken the read. A read that is given up is taken back with
//! everything it cleared, and so is a Mark as Read the homeserver refuses;
//! what the user has seen stays read here also when it is refused.

use std::{
    collections::{BTreeSet, HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
};

use matrix_sdk::{
    Room,
    latest_events::LatestEventValue,
    ruma::{EventId, OwnedEventId, OwnedRoomId, RoomId},
};

use serde::{Deserialize, Serialize};

use super::{Book, Slot};
use crate::{
    account::unread::{Counts, sdk_counts},
    util::now_ms,
};

/// How many reads of a room are kept once the homeserver took them: their
/// receipts come back with the next syncs.
const KEPT: usize = 8;

/// What a read reads.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub(crate) enum Scope {
    /// The room as a whole, its threads too.
    All,
    /// The room's own timeline.
    Main,
    /// One thread, by its root.
    Thread(OwnedEventId),
}

impl Scope {
    /// Whether a message in this thread, or in the room's own timeline, is
    /// in it.
    pub fn has(&self, root: Option<&EventId>) -> bool {
        match self {
            Scope::All => true,
            Scope::Main => root.is_none(),
            Scope::Thread(thread) => root == Some(&**thread),
        }
    }

    /// Whether a receipt in this slot's scope reads no more than it.
    fn covers(&self, slot: &str) -> bool {
        match self {
            Scope::All => true,
            Scope::Main => slot == "main",
            Scope::Thread(thread) => slot == thread.as_str(),
        }
    }
}

/// What a read clears of what is counted here.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Effect {
    /// The messages counted unread that it read.
    pub read: BTreeSet<OwnedEventId>,
    /// Everything older in its scope is read: nothing that is estimated of
    /// what is not held is left.
    pub to_start: bool,
    /// Nothing held came after it.
    pub newest: bool,
}

#[derive(Clone, Debug)]
pub(super) struct OwnRead {
    pub id: u64,
    pub scope: Scope,
    pub event: OwnedEventId,
    pub effect: Effect,
    /// What the SDK counted unread in the room as the read was made, where
    /// that is known (`sdk_count`).
    pub counted: Option<SdkCount>,
    /// The homeserver took it.
    taken: bool,
}

impl OwnRead {
    pub fn taken(&self) -> bool {
        self.taken
    }
}

/// What the SDK and the homeserver count unread in a room: messages,
/// notifications and mentions, then the homeserver's two; with the receipt
/// the SDK counts from, as a sync can bring one and as many new messages.
pub(super) type SdkCount = (Counts, u64, u64, Option<OwnedEventId>);

pub(super) fn sdk_count(room: &Room) -> SdkCount {
    let sliding = room.unread_notification_counts();
    (
        sdk_counts(room),
        sliding.notification_count,
        sliding.highlight_count,
        room.read_receipts().latest_active.map(|read| read.event_id),
    )
}

/// A room's reads made here.
#[derive(Clone, Debug, Default)]
pub(super) struct RoomReads {
    pub reads: VecDeque<OwnRead>,
    /// When one was last taken back, by the numbers the reads have: higher
    /// each time, whichever read it was.
    pub refused: u64,
}

impl RoomReads {
    /// Whether one is on its way to the homeserver.
    pub fn sending(&self) -> bool {
        self.on_their_way().next().is_some()
    }

    pub fn on_their_way(&self) -> impl Iterator<Item = &OwnRead> {
        self.reads.iter().filter(|read| !read.taken)
    }

    /// Whether no read was made or taken back between the two.
    pub fn same(&self, other: &Self) -> bool {
        let last = |reads: &Self| reads.reads.back().map(|read| read.id);
        last(self) == last(other) && self.refused == other.refused
    }

    /// Whether this receipt is one of them coming back.
    pub fn made(&self, (_, scope, event): &Slot) -> bool {
        self.reads
            .iter()
            .any(|read| read.event == *event && read.scope.covers(scope))
    }

    /// The messages they read.
    pub fn messages(&self) -> impl Iterator<Item = &OwnedEventId> {
        self.reads.iter().flat_map(|read| &read.effect.read)
    }
}

#[derive(Default)]
pub(super) struct OwnReads {
    last: std::sync::atomic::AtomicU64,
    rooms: Mutex<HashMap<OwnedRoomId, RoomReads>>,
    /// The last read of each room that was shown as it was made
    /// (`Book::show_read`), while no count published has taken it in.
    pub shown: Mutex<HashMap<OwnedRoomId, u64>>,
}

impl OwnReads {
    pub fn of(&self, room_id: &RoomId) -> RoomReads {
        let rooms = self.rooms.lock().unwrap();
        rooms.get(room_id).cloned().unwrap_or_default()
    }

    fn add(
        &self,
        room_id: &RoomId,
        scope: Scope,
        event: &EventId,
        effect: Effect,
        counted: Option<SdkCount>,
    ) -> OwnRead {
        let mut rooms = self.rooms.lock().unwrap();
        // Numbered under the lock: in the order they are in.
        let id = 1 + self.last.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let read = OwnRead {
            id,
            scope,
            event: event.to_owned(),
            effect,
            counted,
            taken: false,
        };
        let room = rooms.entry(room_id.to_owned()).or_default();
        room.reads.push_back(read.clone());
        read
    }

    pub fn forget(&self, room_id: &RoomId) {
        self.rooms.lock().unwrap().remove(room_id);
        self.shown.lock().unwrap().remove(room_id);
    }

    /// Whether a count that took in the reads up to `applied` comes too
    /// early to be published: a read made since shows already, and the count
    /// that takes it in follows. Forgets a shown read such a count takes in.
    pub fn shown_after(&self, room_id: &RoomId, applied: u64) -> bool {
        let mut shown = self.shown.lock().unwrap();
        match shown.get(room_id) {
            Some(read) if *read > applied => true,
            Some(_) => {
                shown.remove(room_id);
                false
            }
            None => false,
        }
    }
}

/// A read on its way to the homeserver. It stands once it is `taken`, and is
/// taken back when it is dropped before.
#[must_use]
pub(crate) struct ReadHere {
    book: Arc<Book>,
    room_id: OwnedRoomId,
    id: u64,
    taken: bool,
}

impl ReadHere {
    /// The homeserver has the read, or one that reads more.
    pub fn taken(mut self) {
        self.taken = true;
    }

    /// What it cleared, for the next start (`Book::read_before`).
    pub fn effect(&self) -> Effect {
        let rooms = self.book.own.rooms.lock().unwrap();
        let mut reads = rooms.get(&self.room_id).into_iter().flat_map(|r| &r.reads);
        let read = reads.find(|read| read.id == self.id);
        read.map(|read| read.effect.clone()).unwrap_or_default()
    }
}

impl Drop for ReadHere {
    fn drop(&mut self) {
        {
            let mut rooms = self.book.own.rooms.lock().unwrap();
            let Some(room) = rooms.get_mut(&self.room_id) else {
                return;
            };
            if self.taken {
                if let Some(read) = room.reads.iter_mut().find(|read| read.id == self.id) {
                    read.taken = true;
                }
                while room.reads.iter().filter(|read| read.taken).count() > KEPT {
                    let oldest = room.reads.iter().position(|read| read.taken);
                    room.reads.remove(oldest.expect("one is taken"));
                }
            } else {
                room.reads.retain(|read| read.id != self.id);
                let last = &self.book.own.last;
                room.refused = 1 + last.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                // Taken back: what it cleared is counted again, and shows.
                let mut shown = self.book.own.shown.lock().unwrap();
                if shown.get(&self.room_id) == Some(&self.id) {
                    shown.remove(&self.room_id);
                }
            }
        }
        let _ = self.book.again.send(self.room_id.clone());
    }
}

/// The replies of a thread on screen around a read of it.
pub(crate) struct ThreadView {
    /// Those up to the one read, with its time.
    pub read: HashSet<OwnedEventId>,
    pub ts: u64,
    /// Those after it.
    pub after: HashSet<OwnedEventId>,
}

impl Book {
    /// Takes in a read the user makes here now, up to `event`, as it is
    /// made: the room is counted again at once.
    pub(crate) async fn read_here(
        self: &Arc<Self>,
        room: &Room,
        scope: Scope,
        event: &EventId,
        thread: Option<&ThreadView>,
    ) -> ReadHere {
        // What is held after the event stays unread.
        let mut held: HashSet<OwnedEventId> = HashSet::new();
        let mut newer: Option<HashSet<OwnedEventId>> = None;
        if let Some((cache, _handles)) = crate::util::room_event_cache(room).await {
            let _ = cache
                .rfind_map_event_in_memory_by(|found| {
                    let id = found.event_id()?;
                    if id == event && newer.is_none() {
                        newer = Some(held.clone());
                    }
                    held.insert(id.to_owned());
                    None::<()>
                })
                .await;
        }
        if newer.is_none()
            && matches!(
                room.latest_event(),
                LatestEventValue::LocalHasBeenSent { event_id, .. } if event_id == event
            )
        {
            // Sent from here, and newer than anything held.
            newer = Some(HashSet::new());
        }
        let reads = |id: &OwnedEventId, ts: u64| match (&newer, thread) {
            (Some(newer), None) => !newer.contains(id),
            (_, Some(thread)) => {
                thread.read.contains(id)
                    || !thread.after.contains(id)
                        && match &newer {
                            Some(newer) => !newer.contains(id),
                            None => !held.contains(id) && ts <= thread.ts,
                        }
            }
            (None, None) => id == event,
        };
        let room_id = room.room_id();
        let read: BTreeSet<OwnedEventId> = self
            .published(room_id)
            .iter()
            .flat_map(|counting| counting.entries.iter())
            .filter(|entry| scope.has(entry.root.as_deref()))
            .filter_map(|entry| {
                // The edit of a message read before is read by itself.
                let id = match (&entry.edit, &entry.revision) {
                    (Some(_), Some(revision)) => revision,
                    _ => &entry.id,
                };
                reads(id, entry.ts).then(|| id.clone())
            })
            .collect();
        let to_start = match thread {
            // Up to its newest reply: what the homeserver counted of it is
            // read.
            Some(thread) => thread.after.is_empty(),
            None => newer.is_some(),
        };
        let newest = newer.as_ref().is_some_and(HashSet::is_empty);
        let effect = Effect {
            read,
            to_start,
            newest,
        };
        let shown = match scope {
            Scope::All => newest,
            Scope::Main => thread.is_none(),
            Scope::Thread(_) => false,
        };
        let own = self
            .own
            .add(room_id, scope, event, effect, Some(sdk_count(room)));
        // Shown as it is made, before the room is counted again: a count
        // takes long on a busy device, and the user's own act does not wait
        // for it.
        if shown {
            self.show_read(room_id, &own);
        }
        let _ = self.again.send(room_id.to_owned());
        ReadHere {
            book: self.clone(),
            room_id: room_id.to_owned(),
            id: own.id,
            taken: false,
        }
    }

    /// Takes in a read of the run before that the homeserver has not taken,
    /// with what it cleared then: the rooms' records are restored as it
    /// leaves them, and the counts of this run take it in as any other.
    pub(crate) fn read_before(
        self: &Arc<Self>,
        room_id: &RoomId,
        scope: Scope,
        event: &EventId,
        effect: Effect,
    ) -> ReadHere {
        let own = self.own.add(room_id, scope, event, effect, None);
        ReadHere {
            book: self.clone(),
            room_id: room_id.to_owned(),
            id: own.id,
            taken: false,
        }
    }
}

/// A room's manual unread mark as the user sets or clears it here, by the
/// same rule: it shows at once, and goes back to what the homeserver has
/// only if that refuses it. It stands until the homeserver's own word of it
/// is in, or a newer one.
#[derive(Debug)]
struct OwnMark {
    id: u64,
    unread: bool,
    /// The homeserver took it.
    taken: bool,
    /// It came back with a sync, maybe before the answer did.
    came: bool,
    /// One made here before it, which it undid, has not come back yet: that
    /// one is still to come, and older than this.
    undid: bool,
}

pub(super) struct OwnMarks {
    last: std::sync::atomic::AtomicU64,
    /// In the order they were made: the last one shows.
    rooms: Mutex<HashMap<OwnedRoomId, Vec<OwnMark>>>,
    /// The last time each room was marked unread here.
    unread: Mutex<HashMap<OwnedRoomId, u64>>,
    /// When each room was marked, here or elsewhere.
    set: Mutex<HashMap<OwnedRoomId, MarkSet>>,
    /// Since when that is followed, in milliseconds.
    since: u64,
}

/// The last word of a room's mark known here.
#[derive(Clone, Copy, Default)]
struct MarkSet {
    unread: bool,
    /// When it was set, as known here; 0 when it was there already.
    at: u64,
}

impl MarkSet {
    /// One told of again is as old as it was.
    fn told(&mut self, unread: bool) {
        if unread && !self.unread {
            self.at = now_ms();
        }
        self.unread = unread;
    }
}

impl Default for OwnMarks {
    fn default() -> Self {
        Self {
            last: Default::default(),
            rooms: Default::default(),
            unread: Default::default(),
            set: Default::default(),
            since: now_ms(),
        }
    }
}

impl OwnMarks {
    /// What the user last made of the mark here, while the homeserver's word
    /// of it is not in.
    pub fn of(&self, room_id: &RoomId) -> Option<bool> {
        let rooms = self.rooms.lock().unwrap();
        rooms.get(room_id)?.last().map(|mark| mark.unread)
    }

    /// Whether the user marked the room unread here in this run.
    pub fn marked_here(&self, room_id: &RoomId) -> bool {
        self.unread.lock().unwrap().contains_key(room_id)
    }

    /// Whether one is on its way to the homeserver.
    pub fn sending(&self, room_id: &RoomId) -> bool {
        let rooms = self.rooms.lock().unwrap();
        let marks = rooms.get(room_id);
        marks.is_some_and(|marks| marks.iter().any(|mark| !mark.taken))
    }

    pub fn forget(&self, room_id: &RoomId) {
        self.rooms.lock().unwrap().remove(room_id);
        self.unread.lock().unwrap().remove(room_id);
        self.set.lock().unwrap().remove(room_id);
    }

    /// Whether the room was marked unread after `at`, here or elsewhere, or
    /// may have been.
    pub fn set_since(&self, room_id: &RoomId, at: u64) -> bool {
        let set = self.set.lock().unwrap().get(room_id).copied();
        self.since > at || set.is_some_and(|set| set.unread && set.at > at)
    }

    /// A sync brought the room's mark; whether that changes what shows.
    pub fn came(&self, room_id: &RoomId, unread: bool) -> bool {
        let mut set = self.set.lock().unwrap();
        set.entry(room_id.to_owned()).or_default().told(unread);
        drop(set);
        self.change(room_id, |marks| {
            // Of the ones the homeserver has, this is the last word: one of
            // them, or newer than them, if not the one they undid.
            marks.retain_mut(|mark| {
                !mark.taken || (mark.unread != unread && std::mem::take(&mut mark.undid))
            });
            for mark in marks {
                mark.came |= mark.unread == unread;
            }
        })
    }

    /// Syncs were missed here, and maybe the marks in them, which the
    /// room's info (`flag`) took in all the same: those taken whose word it
    /// has no longer wait for theirs. One it does not have yet stands: its
    /// sync is still to come, and letting it go would show the room as the
    /// homeserver had it before, and leave a read with no mark to clear.
    pub fn missed(&self, flag: impl Fn(&RoomId) -> Option<bool>) {
        for (room_id, set) in self.set.lock().unwrap().iter_mut() {
            set.told(flag(room_id) == Some(true));
        }
        self.rooms.lock().unwrap().retain(|room_id, marks| {
            let flag = flag(room_id);
            marks.retain(|mark| !mark.taken || flag.is_some_and(|flag| flag != mark.unread));
            !marks.is_empty()
        });
    }

    fn change(&self, room_id: &RoomId, change: impl FnOnce(&mut Vec<OwnMark>)) -> bool {
        let mut rooms = self.rooms.lock().unwrap();
        let Some(marks) = rooms.get_mut(room_id) else {
            return false;
        };
        let before = marks.len();
        change(marks);
        let changed = marks.len() != before;
        if marks.is_empty() {
            rooms.remove(room_id);
        }
        changed
    }
}

/// The unread mark a room had when the user read it. Clearing it can wait
/// for the homeserver for long, and one set here meanwhile is not cleared.
pub(crate) struct MarkToClear {
    book: Arc<Book>,
    room_id: OwnedRoomId,
    asked: u64,
}

impl MarkToClear {
    /// Whether the user has not marked the room unread again since.
    pub fn stands(&self) -> bool {
        let marked = self.book.marks.unread.lock().unwrap();
        marked.get(&self.room_id).is_none_or(|id| *id <= self.asked)
    }
}

/// A change of the mark on its way to the homeserver. It stands once it is
/// `taken`, and is taken back when it is dropped before.
#[must_use]
pub(crate) struct MarkHere {
    book: Arc<Book>,
    room: Room,
    id: u64,
    taken: bool,
}

impl MarkHere {
    pub fn taken(mut self) {
        self.taken = true;
    }
}

impl Drop for MarkHere {
    fn drop(&mut self) {
        let room_id = self.room.room_id();
        let flag = self.room.is_marked_unread();
        self.book.marks.change(room_id, |marks| {
            let Some(at) = marks.iter().position(|mark| mark.id == self.id) else {
                return;
            };
            if !self.taken {
                marks.remove(at);
                return;
            }
            // Those before it that the homeserver has are no longer its word.
            // Nor is a clearing still on its way, once the user marked the
            // room unread again: it is given up (`MarkToClear::stands`).
            let id = self.id;
            let unread = marks[at].unread;
            // One of the run before that did not come back until now.
            let mut undid = marks[at].undid && unread == flag;
            marks.retain(|mark| {
                let given_up = unread && !mark.unread;
                let over = mark.id < id && (mark.taken || given_up);
                undid |= over && mark.taken && mark.unread != unread;
                !over
            });
            let Some(at) = marks.iter().position(|mark| mark.id == id) else {
                return;
            };
            if marks[at].came || (unread == flag && !undid) {
                marks.remove(at);
            } else {
                marks[at].taken = true;
                marks[at].undid = undid;
            }
        });
        self.book.show_mark(room_id);
        let _ = self.book.again.send(room_id.to_owned());
    }
}

impl Book {
    /// Whether the homeserver may have the room marked unread, also by a mark
    /// made here that has not come back yet.
    pub(crate) fn may_be_marked(&self, room: &Room) -> bool {
        let rooms = self.marks.rooms.lock().unwrap();
        let marks = rooms.get(room.room_id());
        room.is_marked_unread()
            || marks.is_some_and(|marks| {
                let open = |mark: &OwnMark| mark.unread || (mark.undid && !mark.came);
                marks.iter().any(open)
            })
    }

    /// The mark a read made now is to clear; None where the room has none.
    pub(crate) fn mark_to_clear(self: &Arc<Self>, room: &Room) -> Option<MarkToClear> {
        let there = MarkSet {
            unread: room.is_marked_unread(),
            at: 0,
        };
        let mut set = self.marks.set.lock().unwrap();
        set.entry(room.room_id().to_owned()).or_insert(there);
        drop(set);
        self.may_be_marked(room).then(|| MarkToClear {
            book: self.clone(),
            room_id: room.room_id().to_owned(),
            asked: self.marks.last.load(std::sync::atomic::Ordering::SeqCst),
        })
    }

    /// Whether the room was marked unread after `at` (in milliseconds), here
    /// or on another device, as far as is known here.
    pub(crate) fn marked_since(&self, room: &Room, at: u64) -> bool {
        self.marks.set_since(room.room_id(), at)
    }

    /// Sets or clears the room's unread mark here now, as the user does.
    /// `None` when it shows so already.
    pub(crate) fn mark_here(self: &Arc<Self>, room: &Room, unread: bool) -> Option<MarkHere> {
        let room_id = room.room_id();
        let shown = self.marks.of(room_id);
        tracing::debug!(target: "dirac_core::reads_trace", %room_id, unread, ?shown, flag = room.is_marked_unread(), "mark here");
        if shown.unwrap_or_else(|| room.is_marked_unread()) == unread {
            return None;
        }
        Some(self.set_mark(room, unread, false))
    }

    /// Clears the room's unread mark as the run before did, by a read whose
    /// clearing the homeserver had not taken by its close. The room's info may
    /// not have that mark: one set shortly before, which the homeserver has,
    /// and whose sync is still to come.
    pub(crate) fn cleared_before(self: &Arc<Self>, room: &Room) -> MarkHere {
        self.set_mark(room, false, !room.is_marked_unread())
    }

    fn set_mark(self: &Arc<Self>, room: &Room, unread: bool, undid: bool) -> MarkHere {
        let room_id = room.room_id();
        let id = {
            let mut rooms = self.marks.rooms.lock().unwrap();
            let id = self
                .marks
                .last
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                + 1;
            rooms.entry(room_id.to_owned()).or_default().push(OwnMark {
                id,
                unread,
                taken: false,
                came: false,
                undid,
            });
            if unread {
                let mut marked = self.marks.unread.lock().unwrap();
                marked.insert(room_id.to_owned(), id);
                let at = now_ms();
                let mut set = self.marks.set.lock().unwrap();
                set.insert(room_id.to_owned(), MarkSet { unread, at });
            }
            id
        };
        self.show_mark(room_id);
        let _ = self.again.send(room_id.to_owned());
        MarkHere {
            book: self.clone(),
            room: room.clone(),
            id,
            taken: false,
        }
    }
}
