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

use futures_util::{StreamExt, future::join};
use matrix_sdk::{
    Client, Room,
    deserialized_responses::TimelineEvent,
    ruma::{
        EventId, OwnedEventId, OwnedRoomId, RoomId, UserId, api::client::push::get_notifications,
    },
    sleep::sleep,
    sync::RoomUpdates,
    timeout::timeout,
};
use tokio::sync::{Notify, broadcast};

use super::{Slot, highlights::has_no_list, own_slots, sliding_of};
use crate::account::{
    unread::{is_message, listed_redacted, peek},
    walks::Walk,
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
    unread: Vec<TimelineEvent>,
    /// The account's receipts that came with a sync since the homeserver was
    /// asked: its answer may not know them.
    during: HashSet<Slot>,
}

impl Rows {
    pub fn unread(&mut self) -> Vec<TimelineEvent> {
        std::mem::take(&mut self.unread)
    }
}

/// The messages of the list no event held has decided yet.
pub(super) struct Waiting {
    order: HashMap<OwnedEventId, usize>,
    ids: HashSet<OwnedEventId>,
    /// The receipts the list was made with: what it has unread, they do not
    /// read.
    known: BTreeSet<Slot>,
}

impl Waiting {
    /// `ids`, listed unread in `rows`, and what an earlier list has left
    /// (`before`), with the room's receipts as they are now.
    pub fn new(
        rows: Rows,
        ids: impl IntoIterator<Item = OwnedEventId>,
        before: Option<Waiting>,
        receipts: &BTreeSet<Slot>,
    ) -> Self {
        let mut ids: HashSet<OwnedEventId> = ids.into_iter().collect();
        ids.extend(before.into_iter().flat_map(|before| before.ids));
        Self {
            order: rows.order,
            ids,
            known: receipts
                .iter()
                .filter(|slot| !rows.during.contains(*slot))
                .cloned()
                .collect(),
        }
    }

    pub fn has(&self, id: &EventId) -> bool {
        self.ids.contains(id)
    }

    /// Leaves out what the events held decide. Whether any is left.
    pub fn retain(&mut self, held: &HashMap<OwnedEventId, usize>) -> bool {
        self.ids.retain(|id| !held.contains_key(id));
        !self.ids.is_empty()
    }

    /// Whether a receipt that came after the list reads this message of it
    /// (a reply in `root` or not): one on a message listed reads what is not
    /// newer; one on an event nobody here knows, everything.
    pub fn read_since(
        &self,
        id: &EventId,
        root: Option<&EventId>,
        receipts: &BTreeSet<Slot>,
        held: &HashMap<OwnedEventId, usize>,
    ) -> bool {
        // An earlier list's is older than all of this one's.
        let place = self.order.get(id).copied().unwrap_or(usize::MAX);
        receipts.difference(&self.known).any(|(_, scope, event)| {
            let in_scope = scope.is_empty()
                || match root {
                    Some(root) => scope == root.as_str(),
                    None => scope == "main",
                };
            in_scope
                && match self.order.get(event) {
                    Some(read) => place >= *read,
                    None => !held.contains_key(event),
                }
        })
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
    /// From when it is asked until its answer is counted: the account's
    /// receipts the syncs bring.
    during: Option<HashMap<OwnedRoomId, HashSet<Slot>>>,
    /// The answer, for the rooms not counted with it yet.
    rooms: HashMap<OwnedRoomId, Rows>,
    /// The messages listed that had no key yet, and those whose key came
    /// since.
    sealed: HashMap<OwnedRoomId, Vec<TimelineEvent>>,
    opened: HashMap<OwnedRoomId, Vec<TimelineEvent>>,
    /// When the last sync was answered, by the same clock.
    synced_at: Option<u64>,
    /// When the first after an absence was.
    back_at: Option<u64>,
}

pub(super) struct Listed {
    state: Mutex<State>,
    wake: Notify,
    arrived: broadcast::Sender<OwnedRoomId>,
}

impl Default for Listed {
    fn default() -> Self {
        Self {
            state: Mutex::default(),
            wake: Notify::new(),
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
        let mut state = self.state.lock().unwrap();
        let mut rows = state.rooms.remove(room_id)?;
        if let Some(during) = &mut state.during {
            rows.during = during.remove(room_id).unwrap_or_default();
        }
        if state.rooms.is_empty() {
            state.during = None;
        }
        Some(rows)
    }

    /// The room's messages listed whose key came since, once.
    pub fn take_opened(&self, room_id: &RoomId) -> Vec<TimelineEvent> {
        let opened = self.state.lock().unwrap().opened.remove(room_id);
        opened.unwrap_or_default()
    }

    /// Forgets a room that is gone.
    pub fn forget(&self, room_id: &RoomId) {
        let mut state = self.state.lock().unwrap();
        state.rooms.remove(room_id);
        state.sealed.remove(room_id);
        state.opened.remove(room_id);
    }

    /// Takes in a sync answered at `now`: the first after an absence, or one
    /// that came with it, that skipped messages has the list asked for.
    pub fn synced(&self, updates: &RoomUpdates, user_id: &UserId, now: u64) {
        let mut state = self.state.lock().unwrap();
        if let Some(during) = &mut state.during {
            for (room_id, update) in &updates.joined {
                let slots = (update.ephemeral.iter())
                    .flat_map(|event| own_slots(event.json().get(), user_id.as_str()));
                during.entry(room_id.clone()).or_default().extend(slots);
            }
        }
        let past = |at: Option<u64>| at.is_some_and(|at| now.saturating_sub(at) >= ABSENCE);
        if past(state.synced_at) {
            state.back_at = Some(now);
        } else if past(state.back_at) {
            state.back_at = None;
        }
        state.synced_at = Some(now);
        if state.back_at.is_some() && updates.joined.values().any(|room| room.timeline.limited) {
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
        let asking = async {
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
            std::future::pending::<()>().await;
        };
        join(asking, self.follow_keys(client)).await;
    }

    /// Reads the messages listed that had no key once it comes.
    async fn follow_keys(&self, client: &Client) {
        let Some(keys) = client.encryption().room_keys_received_stream().await else {
            return;
        };
        let mut keys = std::pin::pin!(keys);
        while let Some(received) = keys.next().await {
            // Keys missed may be of any room.
            let came: Option<HashSet<OwnedRoomId>> = received
                .ok()
                .map(|keys| keys.into_iter().map(|key| key.room_id).collect());
            let sealed: Vec<_> = {
                let mut state = self.state.lock().unwrap();
                let came = |room_id: &OwnedRoomId, _: &mut _| {
                    came.as_ref().is_none_or(|came| came.contains(room_id))
                };
                state.sealed.extract_if(came).collect()
            };
            for (room_id, events) in sealed {
                let (opened, sealed) = open(client, &room_id, events).await;
                {
                    let mut state = self.state.lock().unwrap();
                    if !sealed.is_empty() {
                        state
                            .sealed
                            .entry(room_id.clone())
                            .or_default()
                            .extend(sealed);
                    }
                    if opened.is_empty() {
                        continue;
                    }
                    state
                        .opened
                        .entry(room_id.clone())
                        .or_default()
                        .extend(opened);
                }
                let _ = self.arrived.send(room_id);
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
        let walk = Walk::of_record(user_id).await;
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
            if !item.read && !removed && is_message(&peeked) && peeked.sender != user_id.as_str() {
                event.set_push_actions(item.actions);
                rows.unread.push(event);
            }
        }
        rooms.retain(|_, rows| !rows.unread.is_empty());
        let mut still_sealed = HashMap::new();
        for (room_id, rows) in &mut rooms {
            let (sealed, plain) = (std::mem::take(&mut rows.unread).into_iter())
                .partition(|event| peek(event).is_some_and(|p| p.kind == "m.room.encrypted"));
            rows.unread = plain;
            let (opened, sealed) = open(client, room_id, sealed).await;
            rows.unread.extend(opened);
            rows.unread.extend(sealed.iter().cloned());
            if !sealed.is_empty() {
                still_sealed.insert(room_id.clone(), sealed);
            }
        }
        let changed: Vec<OwnedRoomId> = rooms.keys().cloned().collect();
        tracing::debug!(rooms = changed.len(), "read the list of notifications");
        {
            let mut state = self.state.lock().unwrap();
            if rooms.is_empty() {
                state.during = None;
            }
            state.rooms = rooms;
            state.sealed = still_sealed;
            state.opened.clear();
        }
        for room_id in changed {
            let _ = self.arrived.send(room_id);
        }
    }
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
