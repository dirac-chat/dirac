//! The unread messages this device does not hold, by the homeserver's list
//! of notifications.
//!
//! Synapse's sliding sync counts nothing, and brings a room's newest messages
//! only: after a start, or an absence it skipped messages over, what is in
//! between is known to nobody here until the room is opened. One page of
//! `GET /_matrix/client/v3/notifications` names the newest hundred of them,
//! with what of it is read. It is asked for once then, and never again by
//! itself: a request that fails is not repeated, and what shows stays.
//!
//! Its unread messages count as any unread message that is not held
//! (`Memory::candidates`): by the same rules, once by their event, and until
//! something reads or removes them.

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::Mutex,
    time::Duration,
};

use futures_util::StreamExt;
use matrix_sdk::{
    Client, Room, RoomState,
    deserialized_responses::TimelineEvent,
    event_cache::RoomEventCache,
    ruma::{
        EventId, OwnedEventId, OwnedRoomId, RoomId, UserId,
        api::client::{push::get_notifications, room::get_room_event},
    },
    sleep::sleep,
    sync::{JoinedRoomUpdate, RoomUpdates},
    timeout::timeout,
};
use tokio::sync::{Notify, broadcast};

use super::{Reads, Slot, Walk, highlights::has_no_list, own_slots, sliding_of};
use crate::account::{
    unread::{is_message, listed_redacted, peek},
    walks,
};
use crate::util::now_ms;

/// How many of the newest notifications are asked for: one page.
const LIMIT: u32 = 100;
/// The shortest time between two requests, in milliseconds.
#[cfg(not(test))]
const APART: u64 = 5 * 60_000;
#[cfg(test)]
const APART: u64 = 600;
/// A sync is answered every 30 seconds at least. One that comes this long
/// after the last ends an absence: the device slept, had no network, or the
/// app was away. In milliseconds.
const ABSENCE: u64 = 60_000;
/// Lets the answer that ended an absence be followed by what comes with it.
#[cfg(not(test))]
const GATHER: Duration = Duration::from_millis(500);
#[cfg(test)]
const GATHER: Duration = Duration::from_millis(20);

/// What the list has of one room.
#[derive(Default)]
pub(super) struct Rows {
    /// The place of every message listed, read or not, 0 the newest.
    order: HashMap<OwnedEventId, usize>,
    pub unread: Vec<TimelineEvent>,
    /// Those the homeserver has as read.
    pub read: Vec<OwnedEventId>,
    /// The account's receipts that came with a sync since the homeserver was
    /// asked: its answer may not know them.
    during: HashSet<Slot>,
}

/// The last list, as the count of a room needs it to tell what reads the
/// messages only listed (`Candidate::listed`).
#[derive(Default)]
pub(super) struct Page {
    order: HashMap<OwnedEventId, usize>,
    /// The receipts the list was made with: they read none of the messages
    /// it has as unread.
    spent: BTreeSet<Slot>,
    /// The messages of receipts that nobody here knows and that were asked
    /// for, and what came of it.
    asked: HashMap<OwnedEventId, Asked>,
    /// Those not asked for: they read nothing as long as nothing is known of
    /// them.
    unknown: Vec<Unknown>,
    /// Those to be asked for now.
    to_ask: Vec<OwnedEventId>,
}

/// What asking for the message of a receipt came to.
#[derive(Clone, Copy)]
pub(super) enum Asked {
    /// Nothing yet, or an answer that tells nothing: not asked again.
    Once,
    /// The message was sent then.
    Sent(u64),
    /// It failed then, for a reason that may pass.
    Failed(u64),
}

impl Asked {
    /// Whether the message may be asked for, a while after it failed.
    fn again(self) -> bool {
        matches!(self, Self::Failed(at) if now_ms().checked_sub(at).is_none_or(|ago| ago >= APART))
    }
}

struct Unknown {
    event: OwnedEventId,
    /// The receipt's thread, as in a `Slot`.
    scope: String,
    /// When the receipt was made.
    made: u64,
}

/// What a receipt reads of the messages only listed.
pub(super) struct Reach {
    /// Its thread, as in a `Slot`.
    scope: String,
    /// The message it is on.
    event: OwnedEventId,
    upto: Upto,
}

enum Upto {
    /// The messages from this place of the list on.
    Place(usize),
    /// The messages sent before this time: which of two sent at the same
    /// time came first, nobody says.
    Time(u64),
}

impl Page {
    /// Takes in the room's part of a newer list, with its receipts as they
    /// are now.
    pub fn renew(&mut self, rows: Rows, receipts: &BTreeSet<Slot>) {
        self.order = rows.order;
        self.spent = receipts
            .difference(&rows.during.into_iter().collect())
            .cloned()
            .collect();
    }

    /// What the receipts that came after the list read of it.
    ///
    /// One on a message held is the walk's to place. One on a message
    /// neither held nor listed (it notified nobody, or is further back) may
    /// be from before some of those listed, whenever it was made: it reads
    /// nothing until the time of that message is known.
    pub(super) async fn reaches(
        &mut self,
        reads: &Reads,
        walk: &Walk,
        cache: &RoomEventCache,
    ) -> Vec<Reach> {
        self.spent.retain(|slot| reads.slots.contains(slot));
        self.asked
            .retain(|event, _| reads.slots.iter().any(|(_, _, id)| id == event));
        self.unknown.clear();
        let mut reaches = Vec::new();
        for slot in &reads.slots {
            let (_, scope, event) = slot;
            if self.spent.contains(slot) {
                continue;
            }
            let upto = if let Some(place) = self.order.get(event) {
                Upto::Place(*place)
            } else if walk.at.contains_key(event) {
                continue;
            } else if let Some(time) = time_of(cache, event).await {
                Upto::Time(time)
            } else {
                match self.asked.get(event) {
                    Some(Asked::Sent(time)) => Upto::Time(*time),
                    Some(asked) if !asked.again() => continue,
                    _ => {
                        self.unknown.push(Unknown {
                            event: event.clone(),
                            scope: scope.clone(),
                            made: reads.times.get(slot).copied().unwrap_or(u64::MAX),
                        });
                        continue;
                    }
                }
            };
            reaches.push(Reach {
                scope: scope.clone(),
                event: event.clone(),
                upto,
            });
        }
        reaches
    }

    /// A message only listed stays, a reply in `root` or none, of this time:
    /// the messages of the receipts that may have read it are asked for.
    pub fn stays(&mut self, root: Option<&EventId>, ts: u64) {
        let Self {
            asked,
            unknown,
            to_ask,
            ..
        } = self;
        // A receipt made before the message did not read it.
        let may = |read: &mut Unknown| read.made >= ts && in_scope(&read.scope, root);
        for Unknown { event, .. } in unknown.extract_if(.., may) {
            // Two receipts may be on the one message.
            if !matches!(asked.insert(event.clone(), Asked::Once), Some(Asked::Once)) {
                to_ask.push(event);
            }
        }
    }

    /// The messages to be asked for now.
    pub fn take_to_ask(&mut self) -> Vec<OwnedEventId> {
        std::mem::take(&mut self.to_ask)
    }

    /// Takes in what came of asking for messages.
    pub fn answered(&mut self, answers: HashMap<OwnedEventId, Asked>) {
        self.asked.extend(answers);
    }

    /// Whether one of these reads a message only listed, a reply in `root`
    /// or none, of this time.
    pub fn read(&self, reaches: &[Reach], id: &EventId, root: Option<&EventId>, ts: u64) -> bool {
        // An earlier list's is older than all of this one's.
        let place = self.order.get(id).copied().unwrap_or(usize::MAX);
        reaches.iter().any(|reach| {
            in_scope(&reach.scope, root)
                && match reach.upto {
                    Upto::Place(read) => place >= read,
                    Upto::Time(time) => ts < time || reach.event == id,
                }
        })
    }
}

/// Whether a receipt of this scope is for a reply in `root`, or for a message
/// of the room's own timeline.
pub(super) fn in_scope(scope: &str, root: Option<&EventId>) -> bool {
    scope.is_empty()
        || match root {
            Some(root) => scope == root.as_str(),
            None => scope == "main",
        }
}

/// When a message was sent, where the event cache still has it.
pub(super) async fn time_of(cache: &RoomEventCache, id: &EventId) -> Option<u64> {
    let event = cache.find_event(id).await.ok()??;
    peek(&event)?.origin_server_ts
}

/// When a message was sent, by the homeserver where it is still not held.
async fn sent_at(client: &Client, room_id: &RoomId, id: &EventId) -> Asked {
    let Some(room) = client.get_room(room_id) else {
        return Asked::Once;
    };
    if let Some((cache, _handles)) = crate::util::room_event_cache(&room).await
        && let Some(time) = time_of(&cache, id).await
    {
        return Asked::Sent(time);
    }
    let request = get_room_event::v3::Request::new(room_id.to_owned(), id.to_owned());
    let config = walks::page_config(client);
    match client.send(request).with_request_config(config).await {
        Ok(answer) => {
            let time = answer.event.get_field("origin_server_ts").ok().flatten();
            time.map_or(Asked::Once, Asked::Sent)
        }
        Err(error) => {
            tracing::debug!(%error, "could not read the message of a receipt");
            match crate::error::refused_with(error.as_client_api_error(), &[403, 404]) {
                true => Asked::Once,
                false => Asked::Failed(now_ms()),
            }
        }
    }
}

#[derive(Default)]
struct State {
    /// To be asked for as soon as it may be.
    wanted: bool,
    /// The homeserver has no such list: not asked again.
    unsupported: bool,
    /// When it was last asked, by the device's clock, which goes on while
    /// it sleeps.
    asked_at: Option<u64>,
    /// While the homeserver works on it: the account's receipts the syncs
    /// bring.
    during: Option<HashMap<OwnedRoomId, HashSet<Slot>>>,
    /// The answer, for the rooms not counted with it yet.
    rooms: HashMap<OwnedRoomId, Rows>,
    /// The rooms that count messages only listed, and whether one of them is
    /// sealed.
    waiting: HashMap<OwnedRoomId, bool>,
    /// The rooms whose sealed ones are to be looked at again.
    look: HashSet<OwnedRoomId>,
    /// The sealed ones that were read since, not counted so yet.
    opened: HashMap<OwnedRoomId, Vec<TimelineEvent>>,
    /// The messages of receipts to be asked for (`Page::to_ask`).
    unknown: HashMap<OwnedRoomId, Vec<OwnedEventId>>,
    /// What came of asking, not counted so yet.
    answers: HashMap<OwnedRoomId, HashMap<OwnedEventId, Asked>>,
    /// When the last sync was answered, by the same clock.
    synced_at: Option<u64>,
    /// When the first after an absence was.
    back_at: Option<u64>,
}

pub(super) struct Listed {
    state: Mutex<State>,
    wake: Notify,
    /// `State::look` has a room.
    looks: Notify,
    /// `State::unknown` has a room.
    asks: Notify,
    arrived: broadcast::Sender<OwnedRoomId>,
}

impl Default for Listed {
    fn default() -> Self {
        Self {
            state: Mutex::default(),
            wake: Notify::new(),
            looks: Notify::new(),
            asks: Notify::new(),
            arrived: broadcast::channel(256).0,
        }
    }
}

impl Listed {
    /// The rooms to count again.
    pub fn arrived(&self) -> broadcast::Receiver<OwnedRoomId> {
        self.arrived.subscribe()
    }

    /// What the list has of a room, once.
    pub fn take(&self, room_id: &RoomId) -> Option<Rows> {
        self.state.lock().unwrap().rooms.remove(room_id)
    }

    /// What a count of the room left: whether it has messages only listed,
    /// whether some are sealed, whether some may be `new`, whose key can have
    /// come before they were counted, and the messages of receipts to ask for.
    pub fn counted(
        &self,
        room_id: &RoomId,
        sealed: Option<bool>,
        new: bool,
        to_ask: Vec<OwnedEventId>,
    ) {
        let mut state = self.state.lock().unwrap();
        if !to_ask.is_empty() {
            let unknown = state.unknown.entry(room_id.to_owned()).or_default();
            unknown.extend(to_ask);
            self.asks.notify_one();
        }
        match sealed {
            Some(sealed) => state.waiting.insert(room_id.to_owned(), sealed),
            None => {
                state.unknown.remove(room_id);
                state.waiting.remove(room_id)
            }
        };
        if new && sealed == Some(true) {
            state.look.insert(room_id.to_owned());
            self.looks.notify_one();
        }
    }

    /// The room's messages listed whose key came since, once.
    pub fn take_opened(&self, room_id: &RoomId) -> Vec<TimelineEvent> {
        let opened = self.state.lock().unwrap().opened.remove(room_id);
        opened.unwrap_or_default()
    }

    /// What came of asking for the messages of the room's receipts, once.
    pub fn take_answers(&self, room_id: &RoomId) -> HashMap<OwnedEventId, Asked> {
        let answers = self.state.lock().unwrap().answers.remove(room_id);
        answers.unwrap_or_default()
    }

    /// Forgets a room that is gone.
    pub fn forget(&self, room_id: &RoomId) {
        let mut state = self.state.lock().unwrap();
        state.rooms.remove(room_id);
        state.waiting.remove(room_id);
        state.look.remove(room_id);
        state.opened.remove(room_id);
        state.unknown.remove(room_id);
        state.answers.remove(room_id);
    }

    /// Takes in a sync answered at `now`: the first after an absence, or one
    /// that came with it, that skipped messages has the list asked for.
    pub fn synced(&self, updates: &RoomUpdates, user_id: &UserId, now: u64) {
        let mut state = self.state.lock().unwrap();
        for (room_id, update) in &updates.joined {
            let State { during, rooms, .. } = &mut *state;
            let during = match during {
                Some(during) => during.entry(room_id.clone()).or_default(),
                None => match rooms.get_mut(room_id) {
                    Some(rows) => &mut rows.during,
                    None => continue,
                },
            };
            during.extend(
                (update.ephemeral.iter())
                    .flat_map(|event| own_slots(event.json().get(), user_id.as_str())),
            );
        }
        let past = |at: Option<u64>| at.is_some_and(|at| now.saturating_sub(at) >= ABSENCE);
        if past(state.synced_at) {
            state.back_at = Some(now);
        } else if past(state.back_at) {
            state.back_at = None;
        }
        state.synced_at = Some(now);
        if state.back_at.is_some()
            && updates
                .joined
                .values()
                .any(JoinedRoomUpdate::skipped_events)
        {
            state.back_at = None;
            drop(state);
            self.want();
        }
    }

    /// Tests: as if the device had been away until now.
    #[cfg(test)]
    pub fn pretend_absence(&self) {
        self.state.lock().unwrap().synced_at = Some(now_ms() - ABSENCE);
    }

    fn want(&self) {
        self.state.lock().unwrap().wanted = true;
        self.wake.notify_one();
    }

    /// Tests: how many rooms something is kept of.
    #[cfg(test)]
    pub fn kept(&self) -> usize {
        let state = self.state.lock().unwrap();
        let during = state.during.as_ref().map_or(0, HashMap::len);
        let asking = state.unknown.len() + state.answers.len();
        let sealed = state.waiting.len() + state.look.len() + state.opened.len();
        during + state.rooms.len() + sealed + asking
    }

    /// Asks for the list once `opened`, and after every absence that skipped
    /// messages, each time when `whole_list` says the room list is back in
    /// whole: the receipts of the rooms come with it, and none of them is
    /// then taken for newer than the answer.
    pub async fn run<F: Future<Output = ()>>(
        &self,
        client: &Client,
        opened: impl Future<Output = ()>,
        whole_list: impl Fn() -> F,
    ) {
        opened.await;
        self.want();
        loop {
            let wait = {
                let state = self.state.lock().unwrap();
                if state.unsupported {
                    break;
                }
                let since = state.asked_at.and_then(|at| now_ms().checked_sub(at));
                let wait = since.map_or(0, |since| APART.saturating_sub(since));
                state.wanted.then_some(wait)
            };
            match wait {
                None => self.wake.notified().await,
                Some(wait @ 1..) => {
                    let _ = timeout(self.wake.notified(), Duration::from_millis(wait)).await;
                }
                Some(0) => {
                    sleep(GATHER).await;
                    whole_list().await;
                    super::syncs_settled(client).await;
                    self.ask(client).await;
                }
            }
        }
    }

    /// The rooms with sealed messages only listed that are to be looked at
    /// now: those a key came for (`None`: keys of any room), or that counted
    /// new ones.
    fn to_look_at(&self, came: Option<HashSet<OwnedRoomId>>) -> Vec<OwnedRoomId> {
        let mut state = self.state.lock().unwrap();
        let look = std::mem::take(&mut state.look);
        let sealed = state.waiting.iter().filter(|(_, sealed)| **sealed);
        sealed
            .map(|(room_id, _)| room_id)
            .filter(|room_id| {
                look.contains(*room_id) || came.as_ref().is_none_or(|came| came.contains(*room_id))
            })
            .cloned()
            .collect()
    }

    /// Reads the sealed messages only listed (`sealed_in` a room) once a key
    /// comes.
    pub async fn follow_keys<F: Future<Output = Vec<TimelineEvent>>>(
        &self,
        client: &Client,
        sealed_in: impl Fn(OwnedRoomId) -> F,
    ) {
        let Some(keys) = client.encryption().room_keys_received_stream().await else {
            return;
        };
        let mut keys = std::pin::pin!(keys);
        loop {
            let came = tokio::select! {
                received = keys.next() => match received {
                    Some(Ok(keys)) => Some(keys.into_iter().map(|key| key.room_id).collect()),
                    // Keys missed may be of any room.
                    Some(Err(_)) => None,
                    None => return,
                },
                () = self.looks.notified() => Some(HashSet::new()),
            };
            for room_id in self.to_look_at(came) {
                let sealed = sealed_in(room_id.clone()).await;
                let (opened, _) = open(client, &room_id, sealed).await;
                if !opened.is_empty() {
                    // All that are read now and not counted so: what an
                    // earlier look found is among them.
                    let mut state = self.state.lock().unwrap();
                    // Not of a room left meanwhile.
                    if state.waiting.contains_key(&room_id) {
                        state.opened.insert(room_id.clone(), opened);
                        let _ = self.arrived.send(room_id);
                    }
                }
            }
        }
    }

    /// Asks for the messages of receipts that may have read one only listed,
    /// one after the other: when it was sent says whether it did.
    pub async fn follow_receipts(&self, client: &Client) {
        loop {
            self.asks.notified().await;
            // The message may come right after its receipt.
            sleep(GATHER).await;
            loop {
                let next = {
                    let mut state = self.state.lock().unwrap();
                    let room_id = state.unknown.keys().next().cloned();
                    room_id.and_then(|id| state.unknown.remove_entry(&id))
                };
                let Some((room_id, events)) = next else {
                    break;
                };
                for event in events {
                    let answer = sent_at(client, &room_id, &event).await;
                    let mut state = self.state.lock().unwrap();
                    // Not where the messages listed went meanwhile.
                    if state.waiting.contains_key(&room_id) {
                        let answers = state.answers.entry(room_id.clone()).or_default();
                        answers.insert(event, answer);
                        if matches!(answer, Asked::Sent(_)) {
                            let _ = self.arrived.send(room_id.clone());
                        }
                    }
                }
            }
        }
    }

    async fn ask(&self, client: &Client) {
        // A homeserver whose sync counts tells everything already.
        let counts = |room: &Room| sliding_of(room) != (0, 0);
        if client.joined_rooms().iter().any(counts) {
            self.state.lock().unwrap().wanted = false;
            return;
        }
        let Some(user_id) = client.user_id() else {
            return;
        };
        // Beside no other read of the list, nor right after one that failed.
        let walk = walks::Walk::of_record(user_id).await;
        {
            let mut state = self.state.lock().unwrap();
            state.wanted = false;
            state.asked_at = Some(now_ms());
            state.during = Some(HashMap::new());
        }
        let mut request = get_notifications::v3::Request::new();
        request.limit = Some(LIMIT.into());
        let config = client.request_config().no_replay().costly();
        let answer = client.send(request).with_request_config(config).await;
        let answer = match answer {
            Ok(answer) => {
                walk.finish();
                answer
            }
            Err(error) => {
                tracing::debug!(%error, "could not read the list of notifications");
                let mut state = self.state.lock().unwrap();
                state.during = None;
                if has_no_list(&error) {
                    state.unsupported = true;
                    drop(state);
                    walk.finish();
                }
                return;
            }
        };
        let mut rooms: HashMap<OwnedRoomId, Rows> = HashMap::new();
        for item in answer.notifications {
            let mut event = TimelineEvent::from_plaintext(item.event);
            let (Some(id), Some(peeked)) = (event.event_id().map(ToOwned::to_owned), peek(&event))
            else {
                continue;
            };
            let rows = rooms.entry(item.room_id).or_default();
            let place = rows.order.len();
            if rows.order.contains_key(&id) {
                continue;
            }
            rows.order.insert(id.clone(), place);
            let removed = crate::util::raw_value(event.raw()).is_none_or(|e| listed_redacted(&e));
            if item.read {
                rows.read.push(id);
            } else if !removed && is_message(&peeked) && peeked.sender != user_id.as_str() {
                event.set_push_actions(item.actions);
                rows.unread.push(event);
            }
        }
        {
            // Of a room with nothing unread, only what is counted there of an
            // earlier list matters; of one that is gone, nothing.
            let state = self.state.lock().unwrap();
            rooms.retain(|room_id, rows| {
                (!rows.unread.is_empty() || state.waiting.contains_key(room_id))
                    && client
                        .get_room(room_id)
                        .is_some_and(|room| room.state() == RoomState::Joined)
            });
        }
        for (room_id, rows) in &mut rooms {
            let (sealed, plain) =
                (std::mem::take(&mut rows.unread).into_iter()).partition(is_sealed);
            rows.unread = plain;
            let (opened, sealed) = open(client, room_id, sealed).await;
            rows.unread.extend(opened);
            rows.unread.extend(sealed);
        }
        let changed: Vec<OwnedRoomId> = rooms.keys().cloned().collect();
        tracing::debug!(rooms = changed.len(), "read the list of notifications");
        {
            let mut state = self.state.lock().unwrap();
            let mut during = state.during.take().unwrap_or_default();
            for (room_id, rows) in &mut rooms {
                rows.during = during.remove(room_id).unwrap_or_default();
            }
            state.rooms = rooms;
        }
        for room_id in changed {
            let _ = self.arrived.send(room_id);
        }
    }
}

pub(super) fn is_sealed(event: &TimelineEvent) -> bool {
    peek(event).is_some_and(|peek| peek.kind == "m.room.encrypted")
}

/// Reads sealed messages of a room with the keys this device holds: the read
/// ones, and those still sealed. The key backup is asked for none.
async fn open(
    client: &Client,
    room_id: &RoomId,
    events: Vec<TimelineEvent>,
) -> (Vec<TimelineEvent>, Vec<TimelineEvent>) {
    let (mut opened, mut sealed) = (Vec::new(), Vec::new());
    let room = client.get_room(room_id);
    for event in events {
        let read = match &room {
            Some(room) => room.decrypt_event_with_held_keys(event.raw()).await,
            None => None,
        };
        match read {
            Some(mut read) => {
                // As the homeserver judged it, sealed: that it notifies.
                read.set_push_actions(event.push_actions().unwrap_or_default().to_vec());
                opened.push(read);
            }
            None => sealed.push(event),
        }
    }
    (opened, sealed)
}
