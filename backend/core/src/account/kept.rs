//! What the user did that the homeserver has not taken yet, kept over a close
//! of Dirac: reads, the clearing of a room's unread mark that goes with one,
//! pins, and moves in the lists the user arranges. The next start shows them
//! at once and finishes them.
//!
//! All of them are one record in the state store of the sign-in, and go with
//! it. An act is in memory from the moment it is made and is written only
//! once it is in trouble: a try failed, no answer came for [`SAVE_AFTER`], or
//! the account stops or goes to the background first. One the homeserver
//! takes in time is never written. There is one act for each room and kind:
//! the latest.
//!
//! A read finished here never moves the account's place in a room back: each
//! read of the account the homeserver has by then is placed against it, and
//! where that cannot be told, the kept one is given up. A pin is made to the
//! list the homeserver has when it is sent (`pins`), and so is a move, of
//! which each one is kept (`arranged`).
//!
//! Only a backend that runs its account alone keeps the record, as with the
//! rooms' unread state (`Host::fences_store_writers`). A record that cannot
//! be read is none.

use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex},
    time::Duration,
};

use dirac_protocol::session::DroppedSendKind;
use futures_util::StreamExt;
use matrix_sdk::{
    Room, RoomState,
    ruma::{
        OwnedEventId, OwnedRoomId, RoomId,
        api::client::receipt::create_receipt::v3::ReceiptType as Kind,
        events::receipt::{ReceiptThread, ReceiptType},
        time::Instant,
    },
    sleep::sleep,
    timeout::timeout,
};
use serde::{Deserialize, Serialize};

use super::{
    Active,
    arranged::Move,
    ledger::{self, Effect, MarkHere, MarkToClear, ReadHere, Scope},
    pins::Wish,
    send_queue::{Lost, STALE_AFTER, tell_dropped},
    spaces::{ReadWrites, clear_unread_mark, write_markers},
    timeline::refused_for_good,
};
use crate::util::now_ms;

const KEY: &[u8] = b"chat.dirac.kept-acts";

/// The form of the record: one of another is not read.
const REVISION: u32 = 1;

/// How long an act waits for its answer before it is written.
const SAVE_AFTER: Duration = Duration::from_secs(2);

/// The least time between two writes of the record while the account runs.
const WRITE_EVERY: Duration = Duration::from_secs(1);

/// How long after a write that failed it is made again.
const WRITE_AGAIN: Duration = Duration::from_secs(30);

/// How many kept acts are finished at once.
const AT_ONCE: usize = 4;

/// A read the homeserver has not taken.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(super) struct KeptRead {
    room: OwnedRoomId,
    scope: Scope,
    event: OwnedEventId,
    private: bool,
    /// What it cleared here.
    effect: Effect,
    /// The account's reads the homeserver had when this was written that are
    /// known to be before it.
    #[serde(default)]
    behind: Vec<OwnedEventId>,
}

/// A pin, or the end of one, the homeserver has not taken.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct KeptPin {
    room: OwnedRoomId,
    event: OwnedEventId,
    pinned: bool,
    /// When the user made it, in milliseconds.
    at: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct Record {
    revision: u32,
    #[serde(default)]
    reads: Vec<KeptRead>,
    /// The rooms whose unread mark a read is to clear.
    #[serde(default)]
    clears: Vec<OwnedRoomId>,
    #[serde(default)]
    pins: Vec<KeptPin>,
    /// In the order made.
    #[serde(default)]
    moves: Vec<Move>,
}

impl Record {
    fn decode(bytes: &[u8]) -> Option<Self> {
        let record: Self = crate::util::from_json_slice(bytes).ok()?;
        (record.revision == REVISION).then_some(record)
    }

    fn acts(self) -> impl Iterator<Item = Act> {
        let reads = self.reads.into_iter().map(Act::Read);
        let clears = self.clears.into_iter().map(Act::Clear);
        reads
            .chain(clears)
            .chain(self.pins.into_iter().map(Act::Pin))
            .chain(self.moves.into_iter().map(|made| Act::Move(0, made)))
    }
}

#[derive(Clone, Debug)]
enum Act {
    Read(KeptRead),
    Clear(OwnedRoomId),
    Pin(KeptPin),
    /// With its place among the moves.
    Move(u64, Move),
}

/// What there is one act of.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Key {
    Read(OwnedRoomId, Scope),
    Clear(OwnedRoomId),
    Pin(OwnedRoomId, OwnedEventId),
    Move(u64),
}

impl Act {
    fn key(&self) -> Key {
        match self {
            Act::Read(read) => Key::Read(read.room.clone(), read.scope.clone()),
            Act::Clear(room) => Key::Clear(room.clone()),
            Act::Pin(pin) => Key::Pin(pin.room.clone(), pin.event.clone()),
            Act::Move(seq, _) => Key::Move(*seq),
        }
    }
}

struct Entry {
    id: u64,
    act: Act,
    /// When it is written if the homeserver has not taken it; never where a
    /// later act of the user's undid what it would show at the next start.
    due: Option<Instant>,
    /// It is part of the record.
    saved: bool,
}

#[derive(Default)]
struct State {
    /// Set once the record of the run before is taken in; nothing is kept
    /// where it never is.
    open: bool,
    last: u64,
    acts: BTreeMap<Key, Entry>,
    /// An act of the record changed or went since it was written.
    changed: bool,
    /// The record as written last.
    written: Option<Vec<u8>>,
    /// The rooms a read of the run before was taken up in: the fully-read
    /// marker the homeserver had then, and where the read is.
    markers: HashMap<OwnedRoomId, (Option<OwnedEventId>, OwnedEventId)>,
}

/// The acts of an account the homeserver has not taken.
#[derive(Default)]
pub(crate) struct Kept {
    state: Mutex<State>,
    /// One write at a time.
    writing: tokio::sync::Mutex<()>,
    wake: tokio::sync::Notify,
    /// The account stopped: its writes end, and what is kept is the next
    /// start's.
    stopped: tokio::sync::watch::Sender<bool>,
}

impl Kept {
    fn put(self: &Arc<Self>, act: Act) -> Option<KeptAct> {
        let key = act.key();
        let id = {
            let mut state = self.state.lock().unwrap();
            if !state.open {
                return None;
            }
            state.last += 1;
            let id = state.last;
            // One that takes the place of an act of the record is written at
            // once: neither is in it until then.
            let over = state.acts.get(&key).is_some_and(|entry| entry.saved);
            let due = match over {
                true => Instant::now(),
                false => Instant::now() + SAVE_AFTER,
            };
            let entry = Entry {
                id,
                act,
                due: Some(due),
                saved: false,
            };
            state.acts.insert(key.clone(), entry);
            id
        };
        self.wake.notify_one();
        Some(KeptAct {
            kept: self.clone(),
            key,
            id,
        })
    }

    pub fn clear(self: &Arc<Self>, room: &RoomId) -> Option<KeptAct> {
        self.put(Act::Clear(room.to_owned()))
    }

    pub fn pin(
        self: &Arc<Self>,
        room: &RoomId,
        event: OwnedEventId,
        pinned: bool,
    ) -> Option<KeptAct> {
        self.put(Act::Pin(KeptPin {
            room: room.to_owned(),
            event,
            pinned,
            at: now_ms(),
        }))
    }

    /// Keeps a move, in place of the one it takes the place `seq` of.
    pub(super) fn arrange(self: &Arc<Self>, seq: u64, made: Move) -> Option<KeptAct> {
        self.put(Act::Move(seq, made))
    }

    /// The account stops, after the last write of the record.
    pub fn stop(&self) {
        self.state.lock().unwrap().open = false;
        self.stopped.send_replace(true);
    }

    /// Ends once the account stopped.
    pub async fn stopped(&self) {
        let _ = self.stopped.subscribe().wait_for(|stopped| *stopped).await;
    }

    /// The homeserver refuses requests or is away: what waits is written now.
    pub fn trouble(&self) {
        let mut state = self.state.lock().unwrap();
        let now = Instant::now();
        let mut any = false;
        for entry in state.acts.values_mut().filter(|entry| !entry.saved) {
            if let Some(due) = &mut entry.due {
                *due = now;
                any = true;
            }
        }
        drop(state);
        if any {
            self.wake.notify_one();
        }
    }

    /// The user marked the room unread: a read made before is not kept, or
    /// the next start would show the room read.
    pub fn marked_unread(&self, room: &RoomId) {
        let mut state = self.state.lock().unwrap();
        for key in [
            Key::Read(room.to_owned(), Scope::All),
            Key::Read(room.to_owned(), Scope::Main),
            Key::Clear(room.to_owned()),
        ] {
            if let Some(entry) = state.acts.get_mut(&key) {
                entry.due = None;
                let saved = std::mem::take(&mut entry.saved);
                state.changed |= saved;
            }
        }
        state.markers.remove(room);
        drop(state);
        self.wake.notify_one();
    }

    /// The room's fully-read marker: `stored`, or a read of the run before
    /// for as long as the homeserver says nothing new of it.
    pub fn marker(&self, room: &RoomId, stored: Option<OwnedEventId>) -> Option<OwnedEventId> {
        let state = self.state.lock().unwrap();
        match state.markers.get(room) {
            Some((then, read)) if *then == stored => Some(read.clone()),
            _ => stored,
        }
    }

    fn read_of(&self, room: &RoomId, scope: &Scope) -> Option<OwnedEventId> {
        let state = self.state.lock().unwrap();
        match &state
            .acts
            .get(&Key::Read(room.to_owned(), scope.clone()))?
            .act
        {
            Act::Read(read) => Some(read.event.clone()),
            _ => None,
        }
    }

    /// How long until there is something to write; `None` when nothing is on
    /// its way there.
    fn next_write(&self) -> Option<Duration> {
        let state = self.state.lock().unwrap();
        if state.changed {
            return Some(Duration::ZERO);
        }
        let unsaved = state.acts.values().filter(|entry| !entry.saved);
        unsaved
            .filter_map(|entry| entry.due)
            .min()
            .map(|due| due.saturating_duration_since(Instant::now()))
    }
}

/// An act on its way to the homeserver. Dropped before it is `done`, as when
/// the account stops, it stays for the next start.
#[must_use]
pub(crate) struct KeptAct {
    kept: Arc<Kept>,
    key: Key,
    id: u64,
}

impl KeptAct {
    /// The homeserver took it, or refused it for good, or it is wanted no
    /// more.
    pub fn done(self) {
        let mut state = self.kept.state.lock().unwrap();
        if !state.open || state.acts.get(&self.key).is_none_or(|e| e.id != self.id) {
            return;
        }
        let saved = state.acts.remove(&self.key).is_some_and(|e| e.saved);
        state.changed |= saved || state.written.is_some();
        drop(state);
        self.kept.wake.notify_one();
    }

    /// Whether no later act took its place.
    fn stands(&self) -> bool {
        let state = self.kept.state.lock().unwrap();
        state.acts.get(&self.key).is_some_and(|e| e.id == self.id)
    }
}

/// Which of the account's reads it is.
#[derive(Clone, Copy, PartialEq)]
enum There {
    /// The fully-read marker.
    Marker,
    /// A receipt for the room as a whole.
    Room,
    /// A receipt for the room's own timeline, or the thread.
    Scope,
}

/// What a kept act shows until it is finished.
enum Shown {
    Read(KeptRead, Option<ReadHere>),
    /// None where the room is not known yet, as after its cache was cleared.
    Clear(OwnedRoomId, Option<(MarkHere, Option<MarkToClear>)>),
    Pin(KeptPin, Wish),
}

impl Active {
    /// Keeps a read made here until the homeserver has it. `None` where
    /// nothing is kept, or one of its kind further on is already.
    pub(super) async fn keep_read(
        &self,
        room: &Room,
        scope: Scope,
        event: &OwnedEventId,
        private: bool,
        here: &ReadHere,
    ) -> Option<KeptAct> {
        if let Some(kept) = self.kept.read_of(room.room_id(), &scope)
            && self.read_order_held(room, event, &kept).await == Some(true)
        {
            return None;
        }
        self.kept.put(Act::Read(KeptRead {
            room: room.room_id().to_owned(),
            scope,
            event: event.clone(),
            private,
            effect: here.effect(),
            behind: Vec::new(),
        }))
    }

    /// The account's reads of the room the homeserver has: its fully-read
    /// marker, and its receipts that read what is in `scope`.
    async fn reads_there(&self, room: &Room, scope: &Scope) -> Vec<(There, OwnedEventId)> {
        let own = match scope {
            Scope::Thread(root) => ReceiptThread::Thread(root.clone()),
            _ => ReceiptThread::Main,
        };
        let mut there = match scope {
            Scope::Thread(_) => Vec::new(),
            _ => Vec::from_iter(ledger::fully_read(room).await.map(|e| (There::Marker, e))),
        };
        for (place, thread) in [
            (There::Room, ReceiptThread::Unthreaded),
            (There::Scope, own),
        ] {
            for kind in [ReceiptType::Read, ReceiptType::ReadPrivate] {
                let receipt = room.load_user_receipt(kind, &thread, room.own_user_id());
                if let Ok(Some((event, _))) = receipt.await {
                    there.push((place, event));
                }
            }
        }
        there
    }

    /// Writes the acts that are due, or `all` there are; whether the record
    /// is as it should be.
    pub(super) async fn save_kept(&self, all: bool) -> bool {
        let _writing = self.kept.writing.lock().await;
        let new: Vec<(Key, u64, Act)> = {
            let state = self.kept.state.lock().unwrap();
            let now = Instant::now();
            let due = state.acts.iter();
            due.filter(|(_, entry)| !entry.saved && entry.due.is_some_and(|due| all || due <= now))
                .map(|(key, entry)| (key.clone(), entry.id, entry.act.clone()))
                .collect()
        };
        for (key, id, mut act) in new {
            if let Act::Read(read) = &mut act
                && let Some(room) = self.client.get_room(&read.room)
            {
                for (_, event) in self.reads_there(&room, &read.scope).await {
                    if event != read.event
                        && !read.behind.contains(&event)
                        && self.read_order_held(&room, &read.event, &event).await == Some(false)
                    {
                        read.behind.push(event);
                    }
                }
            }
            let mut state = self.kept.state.lock().unwrap();
            if let Some(entry) = state.acts.get_mut(&key)
                && entry.id == id
                && entry.due.is_some()
            {
                entry.act = act;
                entry.saved = true;
                state.changed = true;
            }
        }
        let bytes = {
            let mut state = self.kept.state.lock().unwrap();
            if !std::mem::take(&mut state.changed) {
                return true;
            }
            let mut record = Record {
                revision: REVISION,
                ..Record::default()
            };
            for entry in state.acts.values().filter(|entry| entry.saved) {
                match entry.act.clone() {
                    Act::Read(read) => record.reads.push(read),
                    Act::Clear(room) => record.clears.push(room),
                    Act::Pin(pin) => record.pins.push(pin),
                    Act::Move(_, made) => record.moves.push(made),
                }
            }
            let any = state.acts.values().any(|entry| entry.saved);
            any.then(|| serde_json::to_vec(&record).unwrap_or_default())
        };
        if bytes == self.kept.state.lock().unwrap().written {
            return true;
        }
        let store = self.client.state_store();
        let written = match &bytes {
            Some(bytes) => store.set_custom_value_no_read(KEY, bytes.clone()).await,
            None => store.remove_custom_value(KEY).await.map(|_| ()),
        };
        let mut state = self.kept.state.lock().unwrap();
        match written {
            Ok(()) => {
                state.written = bytes;
                true
            }
            Err(error) => {
                tracing::warn!(%error, "keeping what the homeserver has not taken failed");
                state.changed = true;
                false
            }
        }
    }

    /// Takes in what the run before left, so that it shows from here on, and
    /// has it finished once the homeserver answers. Before the rooms' unread
    /// state is restored, which then shows as these acts leave it.
    pub(super) async fn take_up_kept(self: &Arc<Self>) {
        let stored = match self.client.state_store().get_custom_value(KEY).await {
            Ok(stored) => stored,
            Err(error) => {
                tracing::warn!(%error, "what the homeserver had not taken could not be read");
                None
            }
        };
        let record = stored.as_deref().and_then(Record::decode);
        {
            let mut state = self.kept.state.lock().unwrap();
            state.open = true;
            // One that says nothing here is removed.
            state.changed = stored.is_some() && record.is_none();
            state.written = stored;
        }
        let too_old = |at: u64| now_ms().saturating_sub(at) > STALE_AFTER.as_millis() as u64;
        // As they are in the record already.
        let take_up = |act: Act| {
            let kept = self.kept.put(act)?;
            if let Some(entry) = self.kept.state.lock().unwrap().acts.get_mut(&kept.key) {
                entry.saved = true;
            }
            Some(kept)
        };
        let mut waiting = Vec::new();
        let mut old_moves: Vec<Move> = Vec::new();
        for act in record.into_iter().flat_map(Record::acts) {
            if let Act::Move(_, made) = act {
                if too_old(made.at) {
                    // One notice for each list.
                    old_moves.retain(|old| old.list() != made.list());
                    old_moves.push(made);
                    self.kept.state.lock().unwrap().changed = true;
                } else {
                    let keep = |seq| take_up(Act::Move(seq, made.clone()));
                    self.arranged.restore(made.clone(), keep);
                }
                continue;
            }
            let Some(kept) = take_up(act.clone()) else {
                break;
            };
            let shown = match act {
                Act::Read(read) => {
                    let here = self.show_kept_read(&read).await;
                    Shown::Read(read, here)
                }
                Act::Clear(room_id) => {
                    let shown = self.client.get_room(&room_id).map(|room| {
                        let mark = self.book.cleared_before(&room);
                        (mark, self.book.mark_to_clear(&room))
                    });
                    Shown::Clear(room_id, shown)
                }
                Act::Pin(pin) if too_old(pin.at) => {
                    tell_dropped(self, lost(&pin, true));
                    kept.done();
                    continue;
                }
                Act::Pin(pin) => {
                    let wish = self.pins.wish(&pin.room, pin.event.clone(), pin.pinned);
                    Shown::Pin(pin, wish)
                }
                Act::Move(..) => continue,
            };
            waiting.push((kept, shown));
        }
        for made in &old_moves {
            self.tell_lost_move(made, true);
        }
        self.finish_arranged();
        self.tasks.spawn_tracked(keep_writing(self.clone()));
        if !waiting.is_empty() {
            self.tasks.spawn_tracked(finish(self.clone(), waiting));
        }
    }

    /// Shows a read of the run before. Not one the store knows another
    /// device has gone past.
    async fn show_kept_read(&self, read: &KeptRead) -> Option<ReadHere> {
        let room = self.client.get_room(&read.room)?;
        for (_, event) in self.reads_there(&room, &read.scope).await {
            if event == read.event
                || self.read_order_held(&room, &read.event, &event).await == Some(true)
            {
                return None;
            }
        }
        if !matches!(read.scope, Scope::Thread(_)) {
            let stored = ledger::fully_read(&room).await;
            let mut state = self.kept.state.lock().unwrap();
            let marker = (stored, read.event.clone());
            state.markers.insert(read.room.clone(), marker);
        }
        let (scope, effect) = (read.scope.clone(), read.effect.clone());
        Some(
            self.book
                .read_before(&read.room, scope, &read.event, effect),
        )
    }

    /// Finishes a read of the run before; whether it stands.
    async fn finish_kept_read(&self, kept: &KeptAct, read: &KeptRead, writes: &ReadWrites) -> bool {
        let Some(room) = self.joined(&read.room) else {
            return false;
        };
        let target = &read.event;
        // Where each read the homeserver has is against this one. What is not
        // known is left alone: this one may be the older.
        let mut ahead = HashMap::new();
        let there = self.reads_there(&room, &read.scope).await;
        for (_, event) in &there {
            if ahead.contains_key(event) {
                continue;
            }
            let at_or_after = if event == target {
                true
            } else if read.behind.contains(event) {
                false
            } else {
                match self.read_order_in_time(&room, target, event).await {
                    Some(at_or_after) => at_or_after,
                    None => return false,
                }
            };
            ahead.insert(event.clone(), at_or_after);
        }
        let mut turn = self.read_turn(&read.room).await;
        // One made since the start took its place, or went further.
        if !kept.stands() {
            return true;
        }
        if let Some(last) = turn.as_ref()
            && self.read_order_in_time(&room, target, last).await != Some(false)
        {
            return true;
        }
        let written = match &read.scope {
            Scope::Main => {
                self.reading_here(&read.room, target).await;
                self.write_seen_read(&room, target, &mut ahead, read.private, writes)
                    .await
            }
            // Another device read all of it, and maybe more.
            Scope::All
                if [There::Marker, There::Room].iter().all(|place| {
                    let mut at = there.iter().filter(|(there, _)| there == place);
                    at.any(|(_, event)| ahead[event])
                }) =>
            {
                return true;
            }
            Scope::All => {
                // Another device read further, maybe without the threads:
                // the room is read as a whole up to there.
                let mut up_to = target.clone();
                for (_, event) in there.iter().filter(|(_, event)| ahead[event]) {
                    if *event != up_to {
                        match self.read_order_in_time(&room, &up_to, event).await {
                            Some(true) => up_to = event.clone(),
                            Some(false) => {}
                            None => return false,
                        }
                    }
                }
                self.reading_here(&read.room, &up_to).await;
                write_markers(&room, up_to, read.private, writes).await
            }
            Scope::Thread(_) if ahead.values().any(|ahead| *ahead) => return true,
            Scope::Thread(root) => {
                self.reading_here(&read.room, target).await;
                let kind = match read.private {
                    true => Kind::ReadPrivate,
                    false => Kind::Read,
                };
                writes
                    .write("marking as read", || {
                        let thread = ReceiptThread::Thread(root.clone());
                        room.send_single_receipt(kind.clone(), thread, target.clone())
                    })
                    .await
            }
        };
        match written {
            Ok(()) => {
                if !matches!(read.scope, Scope::Thread(_)) {
                    *turn = Some(target.clone());
                }
                true
            }
            Err(error) => {
                tracing::info!(%error, "a read kept over a close was not written");
                // What the user has seen stays read here all the same.
                read.scope != Scope::All && refused_for_good(&error)
            }
        }
    }

    /// The room, if the account is in it.
    pub(super) fn joined(&self, room_id: &RoomId) -> Option<Room> {
        let room = self.client.get_room(room_id)?;
        (room.state() == RoomState::Joined).then_some(room)
    }

    async fn finish_kept(self: &Arc<Self>, kept: KeptAct, shown: Shown, writes: &ReadWrites) {
        match shown {
            Shown::Read(read, here) => {
                let stands = self.finish_kept_read(&kept, &read, writes).await;
                match here {
                    Some(here) if stands => here.taken(),
                    here => {
                        drop(here);
                        let mut state = self.kept.state.lock().unwrap();
                        state.markers.remove(&read.room);
                        drop(state);
                        self.book.look_again(&read.room);
                    }
                }
            }
            Shown::Clear(room_id, shown) => {
                let room = self.joined(&room_id);
                let (mark, clear) = match shown {
                    Some((mark, clear)) => (Some(mark), clear),
                    None => {
                        let clear = room.as_ref().map(|room| self.book.mark_to_clear(room));
                        (None, clear.flatten())
                    }
                };
                let cleared = match (room, &clear) {
                    // One another device cleared meanwhile needs nothing. One
                    // that never came here may be there still.
                    (Some(room), Some(clear)) if self.book.may_be_marked(&room) => {
                        clear_unread_mark(&room, writes, || clear.stands()).await
                    }
                    _ => Ok(()),
                };
                if cleared.is_ok()
                    && let Some(mark) = mark
                {
                    mark.taken();
                }
            }
            Shown::Pin(pin, wish) => {
                let made = match self.joined(&pin.room) {
                    Some(room) => self.write_pin(&room, &wish, writes, true).await,
                    None => {
                        self.pins.give_up(&pin.room, &wish);
                        Err(dirac_protocol::BackendError::not_found("not in the room"))
                    }
                };
                if let Err(error) = made {
                    tracing::info!(%error, "a pin kept over a close was refused");
                    self.book.look_again(&pin.room);
                    tell_dropped(self, lost(&pin, false));
                }
            }
        }
        kept.done();
    }
}

/// What the user is told of a pin that is not made.
fn lost(pin: &KeptPin, gave_up: bool) -> Lost {
    Lost {
        what: match pin.pinned {
            true => DroppedSendKind::Pin,
            false => DroppedSendKind::Unpin,
        },
        room_id: pin.room.clone(),
        event_id: Some(pin.event.clone()),
        gave_up,
        identity_replaced: false,
    }
}

/// Finishes the acts of the run before, once this run's syncs have brought
/// what other devices did meanwhile.
async fn finish(active: Arc<Active>, waiting: Vec<(KeptAct, Shown)>) {
    active.first_sync().await;
    active.whole_list().await;
    let writes = &ReadWrites::default().keeping(&active.kept);
    futures_util::stream::iter(waiting)
        .for_each_concurrent(AT_ONCE, |(kept, shown)| {
            let active = active.clone();
            Box::pin(async move { active.finish_kept(kept, shown, writes).await })
        })
        .await;
}

/// Writes the record as acts come to be due, for as long as the account runs.
async fn keep_writing(active: Arc<Active>) {
    loop {
        let woken = active.kept.wake.notified();
        match active.kept.next_write() {
            Some(Duration::ZERO) => {
                let written = active.save_kept(false).await;
                sleep(if written { WRITE_EVERY } else { WRITE_AGAIN }).await;
            }
            Some(wait) => {
                let _ = timeout(woken, wait).await;
            }
            None => woken.await,
        }
    }
}

#[cfg(all(test, not(target_family = "wasm")))]
mod tests;
