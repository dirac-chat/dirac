//! **Not in use**: a sample is a classic sync without `since`, an initial
//! sync, for which a homeserver goes through every room of the account
//! whatever the filter leaves out, and goes on after the client gave up.
//! The app sends none, to any homeserver: every homeserver is taken as one
//! that does not count threads apart, and only the tests of the counts still
//! sample. What follows is how it worked.
//!
//! The homeserver's unread counts of a room, by scope: the room's own
//! timeline and each thread apart, as the homeserver last counted them.
//!
//! Sliding sync gives one pair of counts for a whole room (Synapse gives
//! placeholders), so it cannot tell an unread thread nobody has seen from
//! the room's own timeline. Classic sync can: asked with
//! `unread_thread_notifications`, Synapse and Tuwunel count the room's own
//! timeline and each thread apart, a thread left out of the map counting
//! nothing. So, on a homeserver that says it counts threads apart (it
//! advertises `org.matrix.msc3771`), a room whose history is not all held
//! here is sampled with a classic sync of its own: since-less, so it
//! changes no position of the account's sync, for a few rooms at a time,
//! with no timeout, presence left alone, and just the room's newest event
//! and the account's receipts.
//!
//! Any other homeserver is never sampled: Continuwuity gives the same one
//! pair for the whole room in either sync, and it hands a since-less classic
//! sync the device's to-device messages, which then never reach the
//! account's own sync (room keys, verification). There the room's pair from
//! the account's own sync stands for the room's own timeline, as in v1.9.3.
//!
//! A sample is what the homeserver counted up to its newest event, read up
//! to the receipts it lists. It stands for the room as long as that event
//! is held here and the receipts it lists are the ones held here
//! (`Sample::agrees`); otherwise the room is sampled again, at once and once
//! something here moves (`Samples::want`). A homeserver can list a receipt
//! or a newest event that never comes here (its sliding sync leaves it out):
//! counted again with nothing moved, the sample stands as it is
//! (`Samples::settled`), so that a room never waits for good. What a room
//! showed with nothing read is only taken back by the same counts given
//! twice (`Samples::same_twice`), and fewer than the unread messages held
//! here are only believed then: one answer alone can be wrong.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use matrix_sdk::{
    Client,
    ruma::{OwnedEventId, OwnedRoomId, TransactionId, time::Instant},
};
use serde_json::Value;
use tokio::sync::{Notify, broadcast};

/// How many rooms one sample asks for.
const ROOMS_AT_ONCE: usize = 20;
/// How long a wish for a sample waits for others to join it.
#[cfg(not(test))]
const GATHER: Duration = Duration::from_millis(250);
#[cfg(test)]
const GATHER: Duration = Duration::from_millis(15);
/// The shortest time between two samples when one no longer agrees with
/// what is held (receipts moved, its newest event unloaded): a since-less
/// sync is no small request (Synapse answers it for every room the account
/// is in).
#[cfg(not(test))]
const BETWEEN: Duration = Duration::from_secs(5);
#[cfg(test)]
const BETWEEN: Duration = Duration::from_millis(200);
/// The shortest time between two samples when the last ones only aged:
/// newer messages came in a room whose sample counted more than what is
/// held, which may climb once it is sampled again. A busy room asks with
/// every message.
#[cfg(not(test))]
const AGED_BETWEEN: Duration = Duration::from_secs(10);
#[cfg(test)]
const AGED_BETWEEN: Duration = Duration::from_millis(400);
/// How long a sample that counted nothing in any thread stands while the
/// user reads the room's own timeline (`Sample::no_threads_still`): without
/// it, every message read in an open room asked for another.
#[cfg(not(test))]
const NO_THREADS_FOR: Duration = Duration::from_secs(5 * 60);
#[cfg(test)]
pub(super) const NO_THREADS_FOR: Duration = Duration::from_secs(3);
/// How often a room is sampled with the same held here before a sample that
/// disagrees stands all the same.
const SAME_HELD: u8 = 2;
/// The longest wait after failed samples.
const BACKOFF_AT_MOST: Duration = Duration::from_secs(60);

/// The account's own receipt in one slot: its kind (`m.read` or
/// `m.read.private`), its thread (`""` for none, `"main"`, or a thread's
/// root) and its event.
pub(crate) type Slot = (String, String, OwnedEventId);

/// What one sample of a room gave.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Sample {
    /// The room's newest event when it was counted.
    pub head: Option<OwnedEventId>,
    /// The room's own timeline: (notifications, highlights). `None` when
    /// the response had no counts for the room; a count left out of a pair
    /// it gave counts nothing, as the spec's sync reads.
    pub main: Option<(u32, u32)>,
    /// Each thread with something counted, by its root.
    pub threads: BTreeMap<OwnedEventId, (u32, u32)>,
    /// The account's own receipts it counted from.
    pub receipts: BTreeSet<Slot>,
    /// The room's sliding sync counts when it was asked for: a change of
    /// those since says the homeserver counts something else now.
    pub sliding: (Option<u64>, Option<u64>),
    /// The request it came with, by its number (`Samples::next_request`).
    pub asked: u64,
    /// When it came.
    pub at: Option<Instant>,
}

impl Sample {
    /// Whether both samples counted the same, read up to the same receipts.
    fn counted_as(&self, other: &Sample) -> bool {
        (self.main, &self.threads, &self.receipts) == (other.main, &other.threads, &other.receipts)
    }

    /// Whether it agrees with the receipts held here (`held`): every slot
    /// it lists names the same event here. A slot it does not list says
    /// nothing (one receipt event holds one entry per event, kind and user,
    /// so a slot can drop out of it while the store keeps it).
    pub fn agrees(&self, held: &BTreeSet<Slot>) -> bool {
        self.receipts.iter().all(|slot| held.contains(slot))
    }

    /// Whether it counted nothing in any thread, and still says so: nothing
    /// was read in a thread since (`held`, as in [`Self::agrees`], and
    /// `from`, the first request made after such a read), and it is not
    /// old. A read of the room's own timeline changes nothing in a thread,
    /// so where only the threads are taken from a sample, it needs no other.
    pub fn no_threads_still(&self, held: &BTreeSet<Slot>, from: u64) -> bool {
        self.threads.is_empty()
            && self.asked >= from
            && self.at.is_some_and(|at| at.elapsed() < NO_THREADS_FOR)
            && self
                .receipts
                .iter()
                .all(|slot| slot.1 == "main" || held.contains(slot))
    }
}

#[derive(Default)]
struct State {
    by_room: HashMap<OwnedRoomId, Sample>,
    /// Rooms to sample, with what was held here when it was wished for,
    /// and whether the wish is urgent (`Samples::want`).
    wanted: BTreeMap<OwnedRoomId, (u64, bool)>,
    /// What was held here at each room's last wish: the same wish again
    /// asks for nothing.
    asked: HashMap<OwnedRoomId, u64>,
    /// The wish that each room's last two samples both came back for, with
    /// the same counts.
    same: HashMap<OwnedRoomId, u64>,
    /// How many samples in a row came back for the same wish.
    answered: HashMap<OwnedRoomId, (u64, u8)>,
    /// The homeserver counts threads apart: it advertised threaded receipts
    /// (`org.matrix.msc3771`), or it sent a thread's count.
    split: Option<bool>,
}

impl State {
    /// How many samples in a row came back for this wish.
    fn answers(&self, room_id: &OwnedRoomId, held: u64) -> u8 {
        self.answered
            .get(room_id)
            .filter(|(wish, _)| *wish == held)
            .map_or(0, |(_, answers)| *answers)
    }
}

/// Every room's latest sample, and the rooms to sample.
pub(crate) struct Samples {
    state: Mutex<State>,
    wake: Notify,
    arrived: broadcast::Sender<OwnedRoomId>,
    nonce: AtomicU64,
    /// This run's own, in every request beside its number: the numbers
    /// start over with the app, and Synapse would answer with what it
    /// counted for the run before (`request`).
    run: String,
    /// For tests: the next answer, once it came, tells the first and waits
    /// for the second before it is taken in.
    #[cfg(test)]
    pub(super) answer_held: Mutex<Option<(std::sync::Arc<Notify>, std::sync::Arc<Notify>)>>,
}

impl Default for Samples {
    fn default() -> Self {
        Self {
            state: Mutex::new(State {
                // No homeserver is sampled, so none is known to count
                // threads apart (see the module's head).
                split: if cfg!(test) { None } else { Some(false) },
                ..State::default()
            }),
            wake: Notify::new(),
            arrived: broadcast::channel(1024).0,
            nonce: AtomicU64::new(0),
            run: TransactionId::new().to_string(),
            #[cfg(test)]
            answer_held: Mutex::default(),
        }
    }
}

impl Samples {
    /// The number of the next request: one made from now on has this or a
    /// higher one.
    pub fn next_request(&self) -> u64 {
        self.nonce.load(Ordering::SeqCst)
    }

    pub fn get(&self, room_id: &OwnedRoomId) -> Option<Sample> {
        self.state.lock().unwrap().by_room.get(room_id).cloned()
    }

    /// Whether the homeserver counts threads apart, as far as known.
    pub fn splits(&self) -> bool {
        self.state.lock().unwrap().split.unwrap_or(false)
    }

    /// Whether the homeserver counts threads apart, and so is sampled:
    /// `None` until its features are known.
    pub fn counts_apart(&self) -> Option<bool> {
        self.state.lock().unwrap().split
    }

    /// Asks for a sample of the room, unless one was asked for with the
    /// same `held` (a key of what the room holds here: its receipts and its
    /// newest event) and came back; an urgent one is asked for `SAME_HELD`
    /// times.
    ///
    /// `urgent`: the last sample no longer agrees with what is held; it
    /// goes out soon (`BETWEEN`). Otherwise the last one only aged, and the
    /// next goes out within `AGED_BETWEEN`.
    pub fn want(&self, room_id: &OwnedRoomId, held: u64, urgent: bool) {
        let mut state = self.state.lock().unwrap();
        let answers = state.answers(room_id, held);
        let again = urgent && (1..SAME_HELD).contains(&answers);
        if state.asked.get(room_id) == Some(&held) && !again {
            return;
        }
        let wish = state
            .wanted
            .entry(room_id.clone())
            .or_insert((held, urgent));
        *wish = (held, urgent || wish.1);
        drop(state);
        self.wake.notify_one();
    }

    /// Asks for samples of the room until the homeserver gave the same
    /// counts twice in a row for this `held` (`same_twice`): the first like
    /// one that only aged unless `soon`, and the rest soon.
    pub fn want_twice(&self, room_id: &OwnedRoomId, held: u64, soon: bool) {
        let mut state = self.state.lock().unwrap();
        let came = state.answers(room_id, held) > 0;
        if !came && state.asked.get(room_id) == Some(&held)
            || state.same.get(room_id) == Some(&held)
        {
            return;
        }
        let urgent = came || soon;
        let wish = state
            .wanted
            .entry(room_id.clone())
            .or_insert((held, urgent));
        *wish = (held, urgent || wish.1);
        drop(state);
        self.wake.notify_one();
    }

    /// Whether the homeserver's last two samples of the room came back for
    /// this `held`, with the same counts.
    pub fn same_twice(&self, room_id: &OwnedRoomId, held: u64) -> bool {
        self.state.lock().unwrap().same.get(room_id) == Some(&held)
    }

    /// Whether the homeserver gave the same room with the same `held` often
    /// enough that asking again would change nothing.
    pub fn settled(&self, room_id: &OwnedRoomId, held: u64) -> bool {
        self.state.lock().unwrap().answers(room_id, held) >= SAME_HELD
    }

    /// Has the homeserver count threads apart, or not.
    #[cfg(test)]
    pub fn set_split(&self, split: bool) {
        self.state.lock().unwrap().split = Some(split);
    }

    /// Whether a sample of the room is wished for.
    #[cfg(test)]
    pub fn is_wanted(&self, room_id: &OwnedRoomId) -> bool {
        self.state.lock().unwrap().wanted.contains_key(room_id)
    }

    /// Forgets a room that is gone.
    pub fn forget(&self, room_id: &OwnedRoomId) {
        let mut state = self.state.lock().unwrap();
        state.by_room.remove(room_id);
        state.wanted.remove(room_id);
        state.asked.remove(room_id);
        state.answered.remove(room_id);
        state.same.remove(room_id);
    }

    /// Rooms whose sample came in.
    pub fn arrived(&self) -> broadcast::Receiver<OwnedRoomId> {
        self.arrived.subscribe()
    }

    /// Nothing is sampled in the app (see the module's head).
    #[cfg(not(test))]
    pub async fn run(&self, _: &Client) {
        std::future::pending::<()>().await;
    }
}

/// The room's counts as sliding sync last gave them.
pub(crate) fn sliding_of(room: &matrix_sdk::Room) -> (Option<u64>, Option<u64>) {
    let counts = room.unread_notification_counts();
    (
        Some(counts.notification_count),
        Some(counts.highlight_count),
    )
}

/// The account's own receipts in a receipt event.
pub(crate) fn own_slots(json: &str, user: &str) -> Vec<Slot> {
    let Ok(event) = serde_json::from_str::<Value>(json) else {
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

/// The sampling itself, for the tests of the counts alone: the request is a
/// classic sync without `since`, which the app never sends (see the module's
/// head).
#[cfg(test)]
mod asking {
    use super::*;
    use crate::util::clamp_u32;
    use matrix_sdk::{
        ruma::{
            UInt,
            api::client::{
                filter::{Filter, FilterDefinition, RoomEventFilter, RoomFilter},
                sync::sync_events::{UnreadNotificationsCount, v3},
            },
        },
        sleep::sleep,
    };

    impl Samples {
        /// Learns whether the homeserver counts threads apart, once.
        async fn learn_split(&self, client: &Client) -> matrix_sdk::Result<bool> {
            if let Some(split) = self.counts_apart() {
                return Ok(split);
            }
            // The sign that it counts threads apart is the one that a classic
            // sync is safe there (`classic_sync`): a sample is one.
            let split = crate::account::classic_sync::allowed(client).await?;
            let mut state = self.state.lock().unwrap();
            Ok(*state.split.get_or_insert(split))
        }

        /// Samples whatever is wished for, for as long as the account runs.
        pub async fn run(&self, client: &Client) {
            let mut failures = 0u32;
            let mut last: Option<Instant> = None;
            loop {
                let notified = self.wake.notified();
                let empty = self.state.lock().unwrap().wanted.is_empty();
                if empty {
                    notified.await;
                    sleep(GATHER).await;
                }
                if let Some(last) = last {
                    // The wishes that come meanwhile join the next one; an
                    // urgent one shortens the wait.
                    loop {
                        let notified = self.wake.notified();
                        let urgent = self.state.lock().unwrap().wanted.values().any(|w| w.1);
                        let between = if urgent { BETWEEN } else { AGED_BETWEEN };
                        let left = between.saturating_sub(last.elapsed());
                        if left.is_zero() {
                            break;
                        }
                        let waited = sleep(left);
                        futures_util::pin_mut!(waited, notified);
                        futures_util::future::select(waited, notified).await;
                    }
                }
                let batch: Vec<(OwnedRoomId, (u64, bool))> = {
                    let mut state = self.state.lock().unwrap();
                    let batch: Vec<_> = state
                        .wanted
                        .iter()
                        .take(ROOMS_AT_ONCE)
                        .map(|(room_id, wish)| (room_id.clone(), *wish))
                        .collect();
                    for (room_id, (held, _)) in &batch {
                        state.wanted.remove(room_id);
                        state.asked.insert(room_id.clone(), *held);
                    }
                    batch
                };
                if batch.is_empty() {
                    continue;
                }
                let rooms: Vec<OwnedRoomId> =
                    batch.iter().map(|(room_id, _)| room_id.clone()).collect();
                let fetched = match self.learn_split(client).await {
                    Ok(true) => {
                        last = Some(Instant::now());
                        self.fetch(client, &rooms).await
                    }
                    Ok(false) => {
                        // Never sampled: every room wished for is counted again
                        // from the account's own sync.
                        let rest: Vec<OwnedRoomId> = {
                            let mut state = self.state.lock().unwrap();
                            state.asked.clear();
                            std::mem::take(&mut state.wanted).into_keys().collect()
                        };
                        for room_id in rooms.into_iter().chain(rest) {
                            let _ = self.arrived.send(room_id);
                        }
                        continue;
                    }
                    Err(error) => Err(error),
                };
                if fetched.is_err() {
                    // Asked again: the same wish is no longer answered.
                    let mut state = self.state.lock().unwrap();
                    for (room_id, wish) in batch {
                        state.asked.remove(&room_id);
                        state.wanted.entry(room_id).or_insert(wish);
                    }
                }
                match fetched {
                    Ok(()) => failures = 0,
                    Err(error) => {
                        failures = failures.saturating_add(1);
                        tracing::debug!(%error, "sampling unread counts failed");
                        let wait = Duration::from_secs(1)
                            .saturating_mul(1 << failures.min(6))
                            .min(BACKOFF_AT_MOST);
                        sleep(wait).await;
                    }
                }
            }
        }

        /// Samples these rooms now, and keeps what comes back for every room
        /// the response has (Synapse lists other rooms too). Only for a
        /// homeserver that counts threads apart (`run`).
        pub async fn fetch(
            &self,
            client: &Client,
            rooms: &[OwnedRoomId],
        ) -> matrix_sdk::Result<()> {
            let sliding: HashMap<OwnedRoomId, (Option<u64>, Option<u64>)> = rooms
                .iter()
                .filter_map(|room_id| {
                    let room = client.get_room(room_id)?;
                    Some((room_id.clone(), sliding_of(&room)))
                })
                .collect();
            // What each room was last wished for with, as of before the request,
            // in this batch or another: a wish made while it is under way holds
            // what the answer may not have counted, and stays a wish.
            let wishes: HashMap<OwnedRoomId, u64> = {
                let state = self.state.lock().unwrap();
                let mut wishes = state.asked.clone();
                wishes.extend(
                    state
                        .wanted
                        .iter()
                        .map(|(room_id, (held, _))| (room_id.clone(), *held)),
                );
                wishes
            };
            let asked = self.nonce.fetch_add(1, Ordering::SeqCst);
            let request = request(rooms, &self.run, asked);
            let response = client.send(request).await?;
            {
                let held = self.answer_held.lock().unwrap().take();
                if let Some((came, go_on)) = held {
                    came.notify_one();
                    go_on.notified().await;
                }
            }
            let user = client
                .user_id()
                .map(ToString::to_string)
                .unwrap_or_default();
            let mut came = Vec::new();
            {
                let mut state = self.state.lock().unwrap();
                for (room_id, joined) in response.rooms.join {
                    let wish = wishes.get(&room_id).copied();
                    let sample = Sample {
                        head: joined.timeline.events.last().and_then(|event| {
                            event.get_field::<OwnedEventId>("event_id").ok().flatten()
                        }),
                        main: pair(&joined.unread_notifications),
                        threads: joined
                            .unread_thread_notifications
                            .iter()
                            .filter_map(|(root, counts)| Some((root.clone(), pair(counts)?)))
                            .filter(|(_, counts)| *counts != (0, 0))
                            .collect(),
                        receipts: joined
                            .ephemeral
                            .events
                            .iter()
                            .flat_map(|event| own_slots(event.json().get(), &user))
                            .collect(),
                        sliding: sliding.get(&room_id).copied().unwrap_or_else(|| {
                            client
                                .get_room(&room_id)
                                .map(|room| sliding_of(&room))
                                .unwrap_or_default()
                        }),
                        asked,
                        at: Some(Instant::now()),
                    };
                    if !sample.threads.is_empty() {
                        state.split = Some(true);
                    }
                    let before = state.by_room.insert(room_id.clone(), sample);
                    let same =
                        before.is_some_and(|before| before.counted_as(&state.by_room[&room_id]));
                    state.same.remove(&room_id);
                    if let Some(held) = wish {
                        if same && state.answers(&room_id, held) > 0 {
                            state.same.insert(room_id.clone(), held);
                        }
                        if state.wanted.get(&room_id).is_some_and(|w| w.0 == held) {
                            state.wanted.remove(&room_id);
                        }
                        state.asked.insert(room_id.clone(), held);
                        let answers = state.answers(&room_id, held).saturating_add(1);
                        state.answered.insert(room_id.clone(), (held, answers));
                    }
                    came.push(room_id);
                }
                // A room the response left out gave nothing to go by: its last
                // wish is answered, and it is sampled again once it moves.
            }
            for room_id in came {
                let _ = self.arrived.send(room_id);
            }
            Ok(())
        }
    }

    /// A pair of counts as the response gives it: `None` when it gave
    /// neither, a count it left out of a pair counting nothing.
    fn pair(counts: &UnreadNotificationsCount) -> Option<(u32, u32)> {
        if counts.notification_count.is_none() && counts.highlight_count.is_none() {
            return None;
        }
        let count = |count: Option<UInt>| clamp_u32(count.map_or(0, u64::from));
        Some((
            count(counts.notification_count),
            count(counts.highlight_count),
        ))
    }

    /// The sample request for these rooms: a since-less classic sync with no
    /// timeout, for each room its newest event, its
    /// counts by thread and the account's receipts, and nothing else. `run` and
    /// `nonce` make each request differ from every other the device made, also
    /// before the app was started again: Synapse answers a since-less request it
    /// answered before with its earlier response for minutes.
    fn request(rooms: &[OwnedRoomId], run: &str, nonce: u64) -> v3::Request {
        let mut timeline = RoomEventFilter::default();
        timeline.limit = Some(UInt::from(1u32));
        timeline.unread_thread_notifications = true;
        timeline.not_types = vec![format!("chat.dirac.sample.{run}.{nonce}")];
        let mut ephemeral = RoomEventFilter::default();
        ephemeral.types = Some(vec!["m.receipt".to_owned()]);
        let mut room = RoomFilter::default();
        room.rooms = Some(rooms.to_vec());
        room.timeline = timeline;
        room.ephemeral = ephemeral;
        room.state = RoomEventFilter::ignore_all();
        room.account_data = RoomEventFilter::ignore_all();
        let mut filter = FilterDefinition::default();
        filter.room = room;
        filter.presence = Filter::ignore_all();
        filter.account_data = Filter::ignore_all();
        let mut request = v3::Request::new();
        request.filter = Some(v3::Filter::FilterDefinition(filter));
        request.timeout = Some(Duration::ZERO);
        request
    }
}
