//! What removes text from the index, kept apart from what adds to it, in a
//! book of the account's own on this device (its state store):
//!
//! - Each removal is written to the book before anything acts on it, and
//!   leaves it only once the index has taken it. The book is read before the
//!   index answers its first read or takes its first write; every change of
//!   it is one read-modify-write under one lock; a write that fails is tried
//!   again, and the index's state says so meanwhile.
//! - Nothing leaves the book by a size limit: past it, a room's redactions
//!   become one repair of the room, which deletes what the index has of it
//!   and fetches a picked room again.
//! - The index takes nothing new while a removal waits (`SearchIndex::apply`),
//!   so a removal never takes text written after it: what a forgotten room
//!   held goes before what a later membership brings is written.
//! - The book's generation counts up whenever a removal is written to it, and
//!   never repeats: it is not in the index's file. Reads leave out what a
//!   waiting removal names, so what was read under a generation shows nothing
//!   removed since it was told.

use std::collections::{HashMap, HashSet};

use dirac_index::model::{Change, Op};
use matrix_sdk::{
    ruma::{OwnedUserId, RoomId},
    sync::RoomUpdates,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{IndexError, SearchIndex, read_event};
use crate::util::raw_value;

/// Where the book is kept.
const KEY: &[u8] = b"dirac.search.book";

/// Past this many removals waiting, a room's redactions are taken together
/// as one repair of the room.
pub(super) const HELD: usize = 100_000;

/// Redactions sent to the index in one request.
const BATCH: usize = 1000;

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Removal {
    Redaction {
        room_id: String,
        event_id: String,
    },
    /// The account left the room: it takes nothing more until a `Join`.
    /// `ended_by` is the account's member event that ended the membership,
    /// where it is known.
    Leave {
        room_id: String,
        #[serde(default)]
        ended_by: Option<String>,
    },
    /// The account forgot the room: all the index has of it goes.
    Forget {
        room_id: String,
        #[serde(default)]
        ended_by: Option<String>,
    },
    /// The search settings deleted what the index has of the room.
    Delete {
        room_id: String,
    },
    /// The search settings deleted the whole index.
    Reset {
        keep_picks: bool,
    },
    /// The room's removals were past the limit: all the index has of it
    /// goes, and a picked room's history is fetched again.
    Repair {
        room_id: String,
    },
    /// The account is in the room again: after the departures before it,
    /// the room takes text again. It removes nothing; it waits in the same
    /// order so that it comes after them.
    Join {
        room_id: String,
    },
}

impl Removal {
    /// The redaction `change` is, if it is one.
    pub(super) fn of(change: &Change) -> Option<Self> {
        match change {
            Change::Redaction { room_id, event_id } => Some(Self::Redaction {
                room_id: room_id.clone(),
                event_id: event_id.clone(),
            }),
            _ => None,
        }
    }

    pub(super) fn room(&self) -> Option<&str> {
        match self {
            Self::Redaction { room_id, .. }
            | Self::Leave { room_id, .. }
            | Self::Forget { room_id, .. }
            | Self::Delete { room_id }
            | Self::Repair { room_id }
            | Self::Join { room_id } => Some(room_id),
            Self::Reset { .. } => None,
        }
    }

    /// Whether it takes text away, which moves the generation on.
    fn removes(&self) -> bool {
        !matches!(self, Self::Join { .. })
    }
}

/// A removal in the book. A forget is written before the account forgets
/// the room, and is `ready` only once the forget succeeded.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(super) struct Waiting {
    pub(super) removal: Removal,
    #[serde(default = "ready")]
    pub(super) ready: bool,
}

fn ready() -> bool {
    true
}

/// The book as it is kept.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub(super) struct Book {
    /// See the module's notes; it only ever counts up.
    pub(super) generation: u64,
    /// In the order they came.
    pub(super) waiting: Vec<Waiting>,
}

impl Book {
    /// Adds `removal` unless it would change nothing, keeping the limit;
    /// whether it was added. A redaction or a reset waiting already is
    /// enough once; a departure or a join is not added again right after
    /// the same one of its room (a room left, joined and left again keeps
    /// all three).
    fn add(&mut self, removal: Removal, ready: bool) -> bool {
        let same = |w: &Waiting| w.removal == removal && w.ready == ready;
        let repeated = match &removal {
            Removal::Redaction { .. } | Removal::Reset { .. } => self.waiting.iter().any(same),
            _ => self
                .waiting
                .iter()
                .rev()
                .find(|w| {
                    w.removal.room() == removal.room()
                        && !matches!(w.removal, Removal::Redaction { .. })
                })
                .is_some_and(same),
        };
        if repeated {
            return false;
        }
        if removal.removes() && ready {
            self.generation += 1;
        }
        self.waiting.push(Waiting { removal, ready });
        hold_within(&mut self.waiting, HELD);
        true
    }

    /// Whether a departure of `room_id` waits, or `room_id` is in `closed`:
    /// a join of it means something only then.
    fn left(&self, room_id: &str, closed: &HashSet<String>) -> bool {
        closed.contains(room_id)
            || self.waiting.iter().any(|w| {
                matches!(
                    &w.removal,
                    Removal::Leave { room_id: r, .. } | Removal::Forget { room_id: r, .. }
                        if r == room_id
                )
            })
    }
}

/// Keeps `waiting` within `limit` without letting any removal go: the room
/// with the most redactions waiting has them replaced by one repair, where
/// the first of them was, until it fits.
pub(super) fn hold_within(waiting: &mut Vec<Waiting>, limit: usize) {
    while waiting.len() > limit {
        let mut counts: HashMap<&str, usize> = HashMap::new();
        for w in waiting.iter() {
            if let Removal::Redaction { room_id, .. } = &w.removal {
                *counts.entry(room_id).or_default() += 1;
            }
        }
        let Some((room_id, count)) = counts.into_iter().max_by_key(|(_, n)| *n) else {
            // Nothing but departures and the like: they are few, one per
            // room, and wait whole.
            return;
        };
        if count < 2 {
            return;
        }
        let room_id = room_id.to_owned();
        tracing::error!(
            %room_id,
            count,
            "the search index has failed for long: the room is deleted from it and fetched again"
        );
        let first = waiting
            .iter()
            .position(
                |w| matches!(&w.removal, Removal::Redaction { room_id: r, .. } if *r == room_id),
            )
            .expect("counted above");
        waiting.retain(
            |w| !matches!(&w.removal, Removal::Redaction { room_id: r, .. } if *r == room_id),
        );
        waiting.insert(
            first.min(waiting.len()),
            Waiting {
                removal: Removal::Repair { room_id },
                ready: true,
            },
        );
    }
}

/// The book as this run holds it.
#[derive(Default)]
pub(super) struct Kept {
    pub(super) book: Book,
    /// Read from the store, or found empty.
    pub(super) loaded: bool,
    /// The last write to the store failed: the book here is ahead of it.
    pub(super) unsaved: bool,
}

/// What reads leave out while removals wait.
#[derive(Default)]
pub(super) struct Hidden {
    all: bool,
    rooms: HashSet<String>,
    events: HashSet<(String, String)>,
}

impl Hidden {
    /// Whether a removal waiting takes all of `room_id`.
    pub(super) fn hides_room(&self, room_id: &str) -> bool {
        self.all || self.rooms.contains(room_id)
    }

    /// Whether a redaction in `room_id` waits.
    pub(super) fn redacts_in(&self, room_id: &str) -> bool {
        self.events.iter().any(|(r, _)| r == room_id)
    }

    pub(super) fn hides(&self, room_id: &str, event_id: &str) -> bool {
        self.all
            || self.rooms.contains(room_id)
            || self
                .events
                .contains(&(room_id.to_owned(), event_id.to_owned()))
    }
}

/// The removal one event stands for, the same for every path a sync's
/// events take: a redaction, or a redacted copy, sealed or not.
pub(super) fn removal_of(room_id: &str, event: &Value, me: &OwnedUserId) -> Option<Removal> {
    read_event(room_id, event, me)
        .as_ref()
        .and_then(Removal::of)
}

/// The removals of one sync: the redactions in every room, the rooms left,
/// each after its redactions, and the rooms the account is in.
pub(super) fn removals_of(updates: &RoomUpdates, me: &OwnedUserId) -> Vec<Removal> {
    let of_events =
        |room_id: &str, events: &[matrix_sdk::deserialized_responses::TimelineEvent]| {
            events
                .iter()
                .filter_map(|event| removal_of(room_id, &raw_value(event.raw())?, me))
                .collect::<Vec<_>>()
        };
    let mut removals = Vec::new();
    for (room_id, update) in &updates.joined {
        removals.extend(of_events(room_id.as_str(), &update.timeline.events));
        removals.push(Removal::Join {
            room_id: room_id.to_string(),
        });
    }
    for (room_id, update) in &updates.left {
        removals.extend(of_events(room_id.as_str(), &update.timeline.events));
        let ended_by = update
            .timeline
            .events
            .iter()
            .rev()
            .filter_map(|event| raw_value(event.raw()))
            .find(|event| {
                event.get("type").and_then(Value::as_str) == Some("m.room.member")
                    && event.get("state_key").and_then(Value::as_str) == Some(me.as_str())
            })
            .and_then(|event| event.get("event_id")?.as_str().map(str::to_owned));
        removals.push(Removal::Leave {
            room_id: room_id.to_string(),
            ended_by,
        });
    }
    removals
}

impl SearchIndex {
    /// Waits until the book is read.
    pub(super) async fn book_loaded(&self) {
        let mut loaded = self.book_read.subscribe();
        let _ = loaded.wait_for(|loaded| *loaded).await;
    }

    /// Changes the book: one at a time, read, changed and written whole.
    /// A failed write keeps the change here and is tried again. A change
    /// that changes nothing writes nothing, unless the last write failed.
    async fn change_book<R>(&self, change: impl FnOnce(&mut Book, &HashSet<String>) -> R) -> R {
        self.book_loaded().await;
        let _writing = self.book_writing.lock().await;
        let (result, next, unchanged) = {
            let kept = self.book.lock().unwrap();
            let closed = self.closed.lock().unwrap();
            let mut next = kept.book.clone();
            let result = change(&mut next, &closed);
            let unchanged = next == kept.book && !kept.unsaved;
            (result, next, unchanged)
        };
        if unchanged {
            return result;
        }
        let saved = self.write_book(&next).await;
        {
            let mut kept = self.book.lock().unwrap();
            kept.book = next;
            kept.unsaved = !saved;
        }
        self.changed.send_modify(|n| *n += 1);
        result
    }

    /// Writes `book` to the store; whether it was written.
    async fn write_book(&self, book: &Book) -> bool {
        let Some(client) = &self.store else {
            return true;
        };
        let value = match serde_json::to_vec(book) {
            Ok(value) => value,
            Err(error) => {
                tracing::error!(%error, "could not write down the search index's removals");
                return false;
            }
        };
        match client.state_store().set_custom_value(KEY, value).await {
            Ok(_) => true,
            Err(error) => {
                tracing::warn!(%error, "could not write down the search index's removals; tried again");
                false
            }
        }
    }

    /// Moves the generation on, for an index made again.
    pub(super) async fn bump_generation(&self) {
        self.change_book(|book, _| book.generation += 1).await;
    }

    /// The generation reads are told, where it can be relied on: the book
    /// is read and written down.
    pub(super) fn generation(&self) -> Option<u64> {
        let kept = self.book.lock().unwrap();
        (kept.loaded && !kept.unsaved).then_some(kept.book.generation)
    }

    /// How many removals wait, and whether the book could not be written.
    pub(super) fn book_state(&self) -> (u64, bool) {
        let kept = self.book.lock().unwrap();
        (
            kept.book.waiting.iter().filter(|w| w.ready).count() as u64,
            kept.unsaved,
        )
    }

    /// What reads leave out now.
    pub(super) fn hidden(&self) -> Hidden {
        let kept = self.book.lock().unwrap();
        let mut hidden = Hidden::default();
        for w in &kept.book.waiting {
            match &w.removal {
                Removal::Redaction { room_id, event_id } => {
                    hidden.events.insert((room_id.clone(), event_id.clone()));
                }
                Removal::Reset { .. } => hidden.all = true,
                Removal::Join { .. } => {}
                removal => {
                    hidden.rooms.extend(removal.room().map(str::to_owned));
                }
            }
        }
        hidden
    }

    /// Whether a removal the index has not taken waits: then the index
    /// takes nothing new.
    pub(super) fn removals_wait(&self) -> bool {
        let kept = self.book.lock().unwrap();
        !kept.loaded || kept.book.waiting.iter().any(|w| w.ready)
    }

    /// Writes `removals` to the book and tries them now. A join is kept
    /// only for a room that left. Whether none waits any more.
    pub(super) async fn remove(&self, removals: Vec<Removal>) -> bool {
        if matches!(self.transport, super::Transport::None) {
            return true;
        }
        if !removals.is_empty() {
            {
                // A room left takes nothing more, and its pick goes.
                let mut picked = self.picked.lock().unwrap();
                for removal in &removals {
                    if let Removal::Leave { room_id, .. } | Removal::Forget { room_id, .. } =
                        removal
                    {
                        picked.remove(room_id);
                    }
                }
            }
            if !self.closed_known.load(std::sync::atomic::Ordering::SeqCst) {
                self.load_closed().await;
            }
            let known = self.closed_known.load(std::sync::atomic::Ordering::SeqCst);
            self.change_book(|book, closed| {
                for removal in removals {
                    if let Removal::Join { room_id } = &removal
                        && known
                        && !book.left(room_id, closed)
                    {
                        continue;
                    }
                    book.add(removal, true);
                }
            })
            .await;
        }
        self.flush_removals().await
    }

    /// Records that the account forgets `room_id`, before it does.
    /// `ended_by` is its member event that ended its membership.
    pub(super) async fn record_forget(&self, room_id: &str, ended_by: Option<String>) {
        let forget = Removal::Forget {
            room_id: room_id.to_owned(),
            ended_by,
        };
        self.change_book(|book, _| book.add(forget, false)).await;
    }

    /// The forget of `room_id` succeeded (or the room was forgotten
    /// already): what the index has of it goes. Whether the index took it.
    pub(super) async fn forgot(&self, room_id: &str) -> bool {
        self.picked.lock().unwrap().remove(room_id);
        self.change_book(|book, _| {
            let recorded = book.waiting.iter_mut().find(|w| {
                !w.ready && matches!(&w.removal, Removal::Forget { room_id: r, .. } if r == room_id)
            });
            match recorded {
                Some(waiting) => {
                    waiting.ready = true;
                    book.generation += 1;
                }
                None => {
                    book.add(
                        Removal::Forget {
                            room_id: room_id.to_owned(),
                            ended_by: None,
                        },
                        true,
                    );
                }
            }
        })
        .await;
        self.flush_removals().await;
        !self
            .book
            .lock()
            .unwrap()
            .book
            .waiting
            .iter()
            .any(|w| matches!(&w.removal, Removal::Forget { room_id: r, .. } if r == room_id))
    }

    /// The forget of `room_id` failed: the account is still in it as it
    /// was, and nothing goes.
    pub(super) async fn forget_failed(&self, room_id: &str) {
        self.change_book(|book, _| {
            book.waiting.retain(|w| {
                w.ready || !matches!(&w.removal, Removal::Forget { room_id: r, .. } if r == room_id)
            });
        })
        .await;
    }

    /// Writes the removals waiting to the index, in order; those it takes
    /// leave the book. A book that could not be written is written again.
    /// Whether none waits any more.
    pub(super) async fn flush_removals(&self) -> bool {
        if matches!(self.transport, super::Transport::None) {
            return true;
        }
        self.book_loaded().await;
        let _flushing = self.flushing.lock().await;
        if self.book.lock().unwrap().unsaved {
            self.change_book(|_, _| ()).await;
        }
        loop {
            let step = {
                let kept = self.book.lock().unwrap();
                next_step(&kept.book.waiting)
            };
            let Some((op, these)) = step else {
                return true;
            };
            let first = these[0].removal.clone();
            let mut done = self.change(op).await;
            // A picked room that was repaired is fetched again.
            if done.is_ok()
                && let Removal::Repair { room_id } = &first
                && self.picked.lock().unwrap().contains(room_id)
            {
                done = self
                    .change(Op::Pick {
                        room_id: room_id.clone(),
                        picked: true,
                    })
                    .await;
                self.wake.notify_one();
            }
            match done {
                Ok(_) => {
                    taken(self, &first).await;
                    self.change_book(|book, _| {
                        book.waiting.retain(|w| !these.contains(w));
                    })
                    .await;
                }
                // There is no index to write to yet: they wait.
                Err(IndexError::Unavailable(_)) => return false,
                Err(IndexError::Failed(error)) => {
                    tracing::warn!(%error, "could not remove from the search index; tried again later");
                    return false;
                }
            }
        }
    }

    /// Reads the book an earlier run left, before anything else reads or
    /// writes the index. A forget the earlier run recorded but did not see
    /// succeed counts if the room is gone from the account's stores, or if
    /// the account's membership there is no longer the one the forget ended
    /// (it was forgotten, then joined again); it is dropped if the
    /// membership is still the same one.
    pub(super) async fn load_book(&self, client: Option<&matrix_sdk::Client>) {
        let mut book = Book::default();
        let mut unsaved = false;
        if let Some(store) = &self.store {
            match store.state_store().get_custom_value(KEY).await {
                Ok(Some(value)) => match serde_json::from_slice::<Book>(&value) {
                    Ok(stored) => book = stored,
                    Err(error) => {
                        // Nothing can be relied on: every room goes, and is
                        // fetched again where picked.
                        tracing::error!(%error, "the search index's removals are unreadable");
                        book.generation = u64::from(u32::MAX);
                        book.add(Removal::Reset { keep_picks: true }, true);
                        unsaved = true;
                    }
                },
                Ok(None) => {}
                Err(error) => {
                    tracing::error!(%error, "could not read the search index's removals");
                    book.generation = u64::from(u32::MAX);
                    book.add(Removal::Reset { keep_picks: true }, true);
                    unsaved = true;
                }
            }
        }
        if let Some(client) = client {
            let mut settled = Vec::with_capacity(book.waiting.len());
            let mut counted = false;
            for mut w in std::mem::take(&mut book.waiting) {
                if let (false, Removal::Forget { room_id, ended_by }) = (w.ready, &w.removal) {
                    if !forget_happened(client, room_id, ended_by.as_deref()).await {
                        continue;
                    }
                    w.ready = true;
                    counted = true;
                }
                settled.push(w);
            }
            book.waiting = settled;
            if counted {
                book.generation += 1;
            }
        }
        {
            let mut kept = self.book.lock().unwrap();
            kept.book = book;
            kept.loaded = true;
            kept.unsaved = unsaved;
        }
        self.book_read.send_replace(true);
    }
}

/// Whether a forget of `room_id` recorded by an earlier run happened: the
/// room is gone from the account's stores, or the account's membership in
/// it is a later one than the one the forget ended.
async fn forget_happened(
    client: &matrix_sdk::Client,
    room_id: &str,
    ended_by: Option<&str>,
) -> bool {
    let Some(room) = RoomId::parse(room_id)
        .ok()
        .and_then(|id| client.get_room(&id))
    else {
        return true;
    };
    let Some(ended_by) = ended_by else {
        return false;
    };
    let Some(me) = client.user_id() else {
        return false;
    };
    let now = room
        .get_member_no_sync(me)
        .await
        .ok()
        .flatten()
        .and_then(|member| member.event().event_id().map(ToString::to_string));
    now.is_some_and(|now| now != ended_by)
}

/// What the rest of the backend learns once the index took `removal`.
async fn taken(search: &SearchIndex, removal: &Removal) {
    match removal {
        Removal::Leave { room_id, .. } | Removal::Forget { room_id, .. } => {
            search.closed.lock().unwrap().insert(room_id.clone());
        }
        Removal::Join { room_id } => {
            search.closed.lock().unwrap().remove(room_id);
        }
        Removal::Delete { room_id } => {
            search.picked.lock().unwrap().remove(room_id);
        }
        Removal::Reset { keep_picks: false } => search.picked.lock().unwrap().clear(),
        Removal::Reset { keep_picks: true }
        | Removal::Redaction { .. }
        | Removal::Repair { .. } => {}
    }
}

/// The next request that takes the first ready removals waiting, and those
/// it takes. A repair of a picked room deletes it, then picks it again.
fn next_step(waiting: &[Waiting]) -> Option<(Op, Vec<Waiting>)> {
    let ready: Vec<&Waiting> = waiting.iter().filter(|w| w.ready).collect();
    let first = *ready.first()?;
    let one = |op| Some((op, vec![first.clone()]));
    match &first.removal {
        Removal::Redaction { .. } => {
            let taken: Vec<Waiting> = ready
                .iter()
                .take(BATCH)
                .take_while(|w| matches!(w.removal, Removal::Redaction { .. }))
                .map(|w| (*w).clone())
                .collect();
            let changes = taken
                .iter()
                .filter_map(|w| match &w.removal {
                    Removal::Redaction { room_id, event_id } => Some(Change::Redaction {
                        room_id: room_id.clone(),
                        event_id: event_id.clone(),
                    }),
                    _ => None,
                })
                .collect();
            Some((Op::Remove { changes }, taken))
        }
        Removal::Leave { room_id, .. } => one(Op::Leave {
            room_id: room_id.clone(),
            forget: false,
        }),
        Removal::Forget { room_id, .. } => one(Op::Leave {
            room_id: room_id.clone(),
            forget: true,
        }),
        Removal::Delete { room_id } => one(Op::Forget {
            room_id: room_id.clone(),
        }),
        Removal::Reset { keep_picks } => one(Op::Reset {
            keep_picks: *keep_picks,
        }),
        Removal::Repair { room_id } => one(Op::Forget {
            room_id: room_id.clone(),
        }),
        Removal::Join { room_id } => one(Op::Apply {
            changes: Vec::new(),
            heads: Vec::new(),
            progress: None,
            joined: vec![room_id.clone()],
            seen: u64::MAX,
        }),
    }
}
