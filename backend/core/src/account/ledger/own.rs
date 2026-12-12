//! The reads the user makes on this device, as the counts take them.
//!
//! A read clears what it reads at once: before the homeserver has taken it,
//! before its receipt comes back with a sync, and whatever the homeserver
//! counted so far. The counts take it as a receipt at its event from the
//! moment the user makes it (`Book::read_here`): the messages counted up to
//! there are read, and nothing estimated of what is before them stays. An
//! answer of the homeserver counts for the room again only when it was asked
//! for after the homeserver had taken the read. A read the homeserver
//! refuses, or that is given up, is taken back with everything it cleared.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
};

use matrix_sdk::{
    Room,
    latest_events::LatestEventValue,
    ruma::{EventId, OwnedEventId, OwnedRoomId, RoomId},
};

use super::{Book, Slot};

/// How many reads of a room are kept once the homeserver took them: their
/// receipts come back with the next syncs.
const KEPT: usize = 8;

/// What a read reads.
#[derive(Clone, Debug, PartialEq, Eq)]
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
    fn has(&self, root: Option<&EventId>) -> bool {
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

#[derive(Clone, Debug)]
pub(super) struct OwnRead {
    pub id: u64,
    pub scope: Scope,
    pub event: OwnedEventId,
    /// The messages counted unread that it read.
    pub read: HashSet<OwnedEventId>,
    /// Everything older in its scope is read: nothing that is estimated of
    /// what is not held is left.
    pub to_start: bool,
    /// Once the homeserver took it: the first request for a sample made
    /// after that (`Samples::next_request`).
    taken: Option<u64>,
}

/// A room's reads made here.
#[derive(Clone, Debug, Default)]
pub(super) struct RoomReads {
    pub reads: VecDeque<OwnRead>,
    /// The last read that was taken back.
    pub refused: u64,
}

impl RoomReads {
    /// Whether one is on its way to the homeserver.
    pub fn sending(&self) -> bool {
        self.reads.iter().any(|read| read.taken.is_none())
    }

    /// The first request for a sample that was made after the homeserver
    /// had taken them all, as far as they are taken.
    pub fn sampled_from(&self) -> u64 {
        let taken = self.reads.iter().filter_map(|read| read.taken);
        taken.max().unwrap_or_default()
    }

    /// Whether this receipt is one of them coming back.
    pub fn made(&self, (_, scope, event): &Slot) -> bool {
        self.reads
            .iter()
            .any(|read| read.event == *event && read.scope.covers(scope))
    }

    /// The messages they read.
    pub fn messages(&self) -> impl Iterator<Item = &OwnedEventId> {
        self.reads.iter().flat_map(|read| &read.read)
    }
}

#[derive(Default)]
pub(super) struct OwnReads {
    last: std::sync::atomic::AtomicU64,
    rooms: Mutex<HashMap<OwnedRoomId, RoomReads>>,
}

impl OwnReads {
    pub fn of(&self, room_id: &RoomId) -> RoomReads {
        let rooms = self.rooms.lock().unwrap();
        rooms.get(room_id).cloned().unwrap_or_default()
    }

    pub fn forget(&self, room_id: &RoomId) {
        self.rooms.lock().unwrap().remove(room_id);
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
}

impl Drop for ReadHere {
    fn drop(&mut self) {
        let next = self.book.samples.next_request();
        {
            let mut rooms = self.book.own.rooms.lock().unwrap();
            let Some(room) = rooms.get_mut(&self.room_id) else {
                return;
            };
            if self.taken {
                if let Some(read) = room.reads.iter_mut().find(|read| read.id == self.id) {
                    read.taken = Some(next);
                }
                while room
                    .reads
                    .iter()
                    .filter(|read| read.taken.is_some())
                    .count()
                    > KEPT
                {
                    let oldest = room.reads.iter().position(|read| read.taken.is_some());
                    room.reads.remove(oldest.expect("one is taken"));
                }
            } else {
                room.reads.retain(|read| read.id != self.id);
                room.refused = room.refused.max(self.id);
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
        let read = self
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
        let id = {
            let mut rooms = self.own.rooms.lock().unwrap();
            // Numbered under the lock: in the order they are in.
            let id = self
                .own
                .last
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                + 1;
            let reads = &mut rooms.entry(room_id.to_owned()).or_default().reads;
            reads.push_back(OwnRead {
                id,
                scope,
                event: event.to_owned(),
                read,
                to_start,
                taken: None,
            });
            id
        };
        let _ = self.again.send(room_id.to_owned());
        ReadHere {
            book: self.clone(),
            room_id: room_id.to_owned(),
            id,
            taken: false,
        }
    }
}
