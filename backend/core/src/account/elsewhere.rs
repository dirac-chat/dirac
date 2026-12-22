//! Whether another of the account's devices has a room in front of the user.
//!
//! A homeserver pushes a message to every device at once, whatever the user
//! looks at. A device the user is not at must stay silent for a message they
//! are reading on another, so it waits a moment for that device's read
//! receipt before it alerts: only in a room where another device of the
//! account showed the user lately ([`RECENT`]), by a receipt or a message of
//! the account's that this device did not send, or by saying so. Anywhere
//! else nothing waits.
//!
//! The evidence only ever decides whether to wait. What silences an alert is
//! that the account has read the message (`ledger::notification_judged`),
//! that the account is typing in the room on another device as it comes, or
//! that another device says it came in front of the user there (`in_front`).

use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};

use matrix_sdk::ruma::events::receipt::{ReceiptThread, ReceiptType};
use matrix_sdk::{
    Room,
    deserialized_responses::TimelineEvent,
    ruma::{EventId, OwnedEventId, OwnedRoomId, RoomId, UserId, time::Instant},
    sync::JoinedRoomUpdate,
};
use serde::{Deserialize, Serialize};

mod in_front;

use super::{Active, ledger::held_notification_was_read};
use crate::host::Host;

/// How long a sign of the user in a room on another device counts: as long
/// as the account stays online after the user's last input
/// (`Host::idle_after`).
const RECENT: Duration = Duration::from_secs(10 * 60);

/// How long a device that syncs waits for the other device's receipt.
pub(super) const SYNC_WAIT: Duration = Duration::from_millis(1500);

/// How many of the reads this device wrote are known as its own.
const WROTE_KEPT: usize = 256;

/// The key the reads this device wrote lately are kept under (IDs only):
/// a process started by a push must not take its own for another device's.
pub(crate) fn wrote_key(slot: &str) -> String {
    format!("read-here/{slot}")
}

/// A read this device wrote.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Wrote {
    event_id: OwnedEventId,
    /// When, in milliseconds since the epoch.
    at: u64,
}

use crate::util::now_ms;

/// Whether `at` is within [`RECENT`] of now. The two clocks may disagree
/// (a homeserver's and this device's): then the wait is left out, or made
/// where none was needed, and nothing else.
fn recent(at: u64, now: u64) -> bool {
    at.abs_diff(now) < RECENT.as_millis() as u64
}

/// The account's other devices, as the syncs show them.
pub(crate) struct Elsewhere {
    host: Arc<dyn Host>,
    key: String,
    state: Mutex<State>,
    /// Whether the reads an earlier run wrote are taken in; keeps the
    /// writes in order.
    loaded: tokio::sync::Mutex<bool>,
    /// The alerts that wait, so that a room's stay in order.
    order: Arc<Order>,
    /// Another device said something of what is in front of the user.
    said: tokio::sync::Notify,
    /// One write at a time of what this device says of it.
    writing: tokio::sync::Mutex<()>,
}

#[derive(Default)]
struct State {
    wrote: VecDeque<Wrote>,
    /// When the user last showed in each room on another device.
    seen: HashMap<OwnedRoomId, u64>,
    /// When this backend last read each room.
    here: HashMap<OwnedRoomId, u64>,
    /// The rooms the account types in now, on any device.
    typing: HashMap<OwnedRoomId, u64>,
    /// When this backend last told a room that the user types.
    typed_here: HashMap<OwnedRoomId, u64>,
    /// What is in front of the user, here and on other devices.
    in_front: in_front::InFront,
}

/// How long a typing notice counts without a newer one: what homeservers
/// keep one at most.
const TYPING_KEPT: Duration = Duration::from_secs(30);

impl Elsewhere {
    pub(crate) fn new(host: Arc<dyn Host>, slot: &str) -> Self {
        Self {
            host,
            key: wrote_key(slot),
            state: Mutex::default(),
            loaded: Default::default(),
            order: Default::default(),
            said: Default::default(),
            writing: Default::default(),
        }
    }

    /// This device is about to write a read of `event_id`. `keep`: pushes
    /// come to this device, whose next process must know of it too.
    pub(crate) async fn reading(&self, room_id: &RoomId, event_id: &EventId, keep: bool) {
        let now = now_ms();
        {
            let mut state = self.state.lock().unwrap();
            state.here.insert(room_id.to_owned(), now);
            Self::signed(&mut state, room_id, now);
            state.wrote.retain(|w| w.event_id != event_id);
            state.wrote.push_back(Wrote {
                event_id: event_id.to_owned(),
                at: now,
            });
            if state.wrote.len() > WROTE_KEPT {
                state.wrote.pop_front();
            }
        }
        if keep {
            let mut loaded = self.loaded.lock().await;
            self.load(&mut loaded).await;
            let json = {
                let state = self.state.lock().unwrap();
                let lately: Vec<&Wrote> =
                    state.wrote.iter().filter(|w| recent(w.at, now)).collect();
                serde_json::to_string(&lately)
            };
            let saved = match json {
                Ok(json) => self.host.save(&self.key, &json).await,
                Err(error) => Err(error.to_string()),
            };
            if let Err(error) = saved {
                tracing::debug!(%error, "could not keep the reads written here");
            }
        }
    }

    /// Takes in the reads an earlier run wrote, once.
    async fn load(&self, loaded: &mut bool) {
        if *loaded {
            return;
        }
        *loaded = true;
        let Ok(Some(json)) = self.host.load(&self.key).await else {
            return;
        };
        let earlier: Vec<Wrote> = serde_json::from_str(&json).unwrap_or_default();
        let mut state = self.state.lock().unwrap();
        for wrote in earlier.into_iter().rev() {
            if !state.wrote.iter().any(|w| w.event_id == wrote.event_id) {
                state.wrote.push_front(wrote);
            }
        }
    }

    /// This device tells the room that the user types.
    pub(crate) fn typing_here(&self, room_id: &RoomId) {
        let mut state = self.state.lock().unwrap();
        state.typed_here.insert(room_id.to_owned(), now_ms());
    }

    /// Takes in what a sync brought of a room, before anything of it is
    /// announced.
    pub(super) fn take(&self, me: &UserId, room_id: &RoomId, update: &JoinedRoomUpdate) {
        self.take_at(me, room_id, update, now_ms());
    }

    fn take_at(&self, me: &UserId, room_id: &RoomId, update: &JoinedRoomUpdate, now: u64) {
        let mut state = self.state.lock().unwrap();
        let mut seen = None;
        for event in &update.ephemeral {
            let Ok(event) = serde_json::from_str::<serde_json::Value>(event.json().get()) else {
                continue;
            };
            match event["type"].as_str() {
                Some("m.typing") => {
                    let mine = event["content"]["user_ids"]
                        .as_array()
                        .is_some_and(|users| users.iter().any(|u| u == me.as_str()));
                    if mine {
                        state.typing.insert(room_id.to_owned(), now);
                    } else {
                        state.typing.remove(room_id);
                    }
                }
                Some("m.receipt") => {
                    for (event_id, at) in own_receipts(&event["content"], me) {
                        if !state.wrote.iter().any(|w| w.event_id == event_id) {
                            seen = seen.max(Some(at));
                        }
                    }
                }
                _ => {}
            }
        }
        for event in &update.timeline.events {
            seen = seen.max(written_elsewhere(event, me));
        }
        if let Some(at) = seen.filter(|at| recent(*at, now)) {
            state.seen.insert(room_id.to_owned(), at);
        }
    }

    /// Whether the account types in the room now, on another device.
    fn types_elsewhere(&self, room_id: &RoomId, now: u64) -> bool {
        let state = self.state.lock().unwrap();
        let lately = |at: Option<&u64>| {
            at.is_some_and(|at| now.saturating_sub(*at) < TYPING_KEPT.as_millis() as u64)
        };
        lately(state.typing.get(room_id)) && !lately(state.typed_here.get(room_id))
    }

    /// Whether the user was in the room on another device lately; with
    /// `windows`, also through this backend, where several windows show the
    /// account (the tabs of a Dirac server): one of them may have it open.
    fn lately(&self, room_id: &RoomId, windows: bool, now: u64) -> bool {
        let state = self.state.lock().unwrap();
        let is = |at: Option<&u64>| at.is_some_and(|at| recent(*at, now));
        is(state.seen.get(room_id))
            || windows && (is(state.here.get(room_id)) || state.in_front.shows(room_id, now))
    }

    /// Whether this device wrote the read of this event.
    fn mine(&self, event_id: &EventId) -> bool {
        self.state
            .lock()
            .unwrap()
            .wrote
            .iter()
            .any(|w| w.event_id == event_id)
    }

    /// Whether the account's receipts in the room, as `room` holds them
    /// (the notification client's), say that the user was there on another
    /// device lately; `None` where it holds none.
    pub(super) async fn lately_by_receipts(&self, room: &Room) -> Option<bool> {
        let mut held = Vec::new();
        for thread in [ReceiptThread::Unthreaded, ReceiptThread::Main] {
            for kind in [ReceiptType::Read, ReceiptType::ReadPrivate] {
                if let Ok(Some((event_id, receipt))) = room
                    .load_user_receipt(kind, &thread, room.own_user_id())
                    .await
                {
                    held.push((event_id, receipt.ts.map_or(0, |ts| ts.get().into())));
                }
            }
        }
        if held.is_empty() {
            return None;
        }
        Some(self.lately_by(&held).await)
    }

    /// Whether one of these receipts of the account, with when, says that
    /// the user was there on another device lately.
    pub(super) async fn lately_by(&self, receipts: &[(OwnedEventId, u64)]) -> bool {
        self.load(&mut *self.loaded.lock().await).await;
        let now = now_ms();
        receipts
            .iter()
            .any(|(event_id, at)| recent(*at, now) && !self.mine(event_id))
    }
}

/// The account's own receipts in a receipt event's content, with when.
pub(super) fn own_receipts(content: &serde_json::Value, me: &UserId) -> Vec<(OwnedEventId, u64)> {
    let mut found = Vec::new();
    for (event_id, kinds) in content.as_object().into_iter().flatten() {
        let Ok(event_id) = OwnedEventId::try_from(event_id.as_str()) else {
            continue;
        };
        for kind in ["m.read", "m.read.private"] {
            if let Some(at) = kinds[kind][me.as_str()]["ts"].as_u64() {
                found.push((event_id.clone(), at));
            }
        }
    }
    found
}

/// When the account sent this event, if it did so on another device: the
/// homeserver gives the device that sent it its transaction ID.
fn written_elsewhere(event: &TimelineEvent, me: &UserId) -> Option<u64> {
    #[derive(Deserialize)]
    struct Sent {
        sender: String,
        #[serde(rename = "type")]
        event_type: String,
        #[serde(default)]
        origin_server_ts: u64,
        #[serde(default)]
        unsigned: serde_json::Value,
        state_key: Option<String>,
    }
    let sent: Sent = serde_json::from_str(event.raw().json().get()).ok()?;
    (sent.sender == me.as_str()
        && sent.state_key.is_none()
        && (sent.event_type == "m.room.encrypted"
            || super::matching::notifying_type(&sent.event_type))
        && !sent.unsigned["transaction_id"].is_string())
    .then_some(sent.origin_server_ts)
}

/// Orders waiting alerts and pushes per room (or globally for clears).
/// Each event waits for those of its room handed over before it; a clear
/// waits for every push before it, so that it closes what they told. No
/// event waits for a clear.
#[derive(Default)]
pub(crate) struct Order {
    state: Mutex<OrderState>,
    changed: tokio::sync::Notify,
}

#[derive(Default)]
struct OrderState {
    next: u64,
    /// The room of each entry under way, none for a clear.
    under_way: std::collections::BTreeMap<u64, Option<OwnedRoomId>>,
}

/// A place in an `Order`, given up when dropped.
pub(crate) struct Place {
    order: Arc<Order>,
    seq: u64,
    room: Option<OwnedRoomId>,
}

impl Order {
    /// The place of an entry handed over now: of an event of `room`, or with
    /// none, a clear.
    pub(crate) fn admit(self: &Arc<Self>, room: Option<OwnedRoomId>) -> Place {
        let mut state = self.state.lock().unwrap();
        let seq = state.next;
        state.next += 1;
        state.under_way.insert(seq, room.clone());
        Place {
            order: self.clone(),
            seq,
            room,
        }
    }

    /// Whether anything of the room has a place.
    pub(crate) fn holds(&self, room_id: &RoomId) -> bool {
        self.state
            .lock()
            .unwrap()
            .under_way
            .values()
            .any(|room| room.as_deref() == Some(room_id))
    }

    /// Waits until no entry is under way, for `patience` at most.
    pub(super) async fn quiet(&self, patience: Duration) {
        let _ = matrix_sdk::timeout::timeout(
            async {
                loop {
                    let changed = self.changed.notified();
                    tokio::pin!(changed);
                    changed.as_mut().enable();
                    if self.state.lock().unwrap().under_way.is_empty() {
                        return;
                    }
                    changed.await;
                }
            },
            patience,
        )
        .await;
    }

    /// Whether an entry before `place` that it must wait for is under way.
    fn ahead(&self, place: &Place) -> bool {
        self.state
            .lock()
            .unwrap()
            .under_way
            .range(..place.seq)
            .any(|(_, room)| match (&place.room, room) {
                (None, _) => true,
                (Some(_), None) => false,
                (Some(mine), Some(theirs)) => mine == theirs,
            })
    }
}

impl Place {
    /// Waits until no entry before this one that it must wait for is under
    /// way, or the deadline; says whether its turn came.
    pub(crate) async fn turn(&self, deadline: Option<Instant>) -> bool {
        loop {
            let changed = self.order.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if !self.order.ahead(self) {
                return true;
            }
            match deadline {
                Some(deadline) => {
                    let now = Instant::now();
                    if now >= deadline
                        || matrix_sdk::timeout::timeout(changed, deadline - now)
                            .await
                            .is_err()
                    {
                        return !self.order.ahead(self);
                    }
                }
                None => changed.await,
            }
        }
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        self.order.state.lock().unwrap().under_way.remove(&self.seq);
        self.order.changed.notify_waiters();
    }
}

/// An alert that waits for the other device (`Active::wait_elsewhere`).
pub(super) struct Waiting {
    place: Place,
    deadline: Instant,
}

impl Active {
    /// The place of a room's alert that has to wait: for the read of
    /// another device, where the user was in the room on one lately, or for
    /// the alerts before it that do. `None`: it goes out at once.
    pub(super) fn waits_elsewhere(&self, room_id: &RoomId) -> Option<Waiting> {
        let elsewhere = &self.elsewhere;
        let now = now_ms();
        let lately = elsewhere.types_elsewhere(room_id, now)
            || elsewhere.lately(room_id, self.shown_in_windows() > 1, now);
        if !lately && !elsewhere.order.holds(room_id) {
            return None;
        }
        let wait = if lately { SYNC_WAIT } else { Duration::ZERO };
        Some(Waiting {
            place: elsewhere.order.admit(Some(room_id.to_owned())),
            deadline: Instant::now() + wait,
        })
    }

    /// Waits until the account has read the event on another device, or
    /// long enough. Says whether the user has it in front of them there:
    /// nothing is told then. Where the account has read it, the teller finds
    /// so itself.
    pub(super) async fn wait_elsewhere(
        &self,
        room: &Room,
        event: &TimelineEvent,
        waiting: &Waiting,
    ) -> bool {
        waiting.place.turn(None).await;
        let room_id = room.room_id();
        let there = || {
            let now = now_ms();
            self.elsewhere.types_elsewhere(room_id, now)
                || event
                    .event_id()
                    .is_some_and(|id| self.elsewhere.in_front_elsewhere(room_id, id))
                // Of several windows on this backend, the one the user is at
                // is silent, and so are the others.
                || self.shown_in_windows() > 1
                    && !in_front::rings(event)
                    && self.elsewhere.in_front_here(room_id, now)
        };
        let started = Instant::now();
        let silent = self.until_read(room, event, waiting.deadline, &there).await;
        tracing::debug!(
            target: "dirac::elsewhere",
            %room_id,
            event_id = ?event.event_id(),
            silent,
            waited = ?started.elapsed(),
            "waited for the other devices"
        );
        silent
    }

    /// Waits until the account has read the event, or `there` says so, but
    /// no longer than `deadline`; says whether.
    async fn until_read(
        &self,
        room: &Room,
        event: &TimelineEvent,
        deadline: Instant,
        there: &impl Fn() -> bool,
    ) -> bool {
        let mut updates = self.client.subscribe_to_room_updates(room.room_id());
        loop {
            // Before the look, so that nothing said after it is missed.
            let said = self.elsewhere.said.notified();
            tokio::pin!(said);
            said.as_mut().enable();
            {
                let _applied = self.client.hold_applied_sync().await;
                if held_notification_was_read(room, event).await {
                    return true;
                }
            }
            if there() {
                return true;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            // A missed update is only looked for again.
            let changed = async {
                tokio::select! {
                    _ = updates.recv() => {},
                    () = said => {},
                }
            };
            let _ = matrix_sdk::timeout::timeout(changed, remaining).await;
        }
    }

    /// `Elsewhere::reading`, for a read this device writes now.
    pub(super) async fn reading_here(&self, room_id: &RoomId, event_id: &EventId) {
        #[cfg(not(target_family = "wasm"))]
        let pushed = self.pusher.state.get().pusher != dirac_protocol::push::PusherState::NoToken;
        #[cfg(target_family = "wasm")]
        let pushed = false;
        self.elsewhere.reading(room_id, event_id, pushed).await;
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::{room_id, serde::Raw, user_id};
    use serde_json::json;

    use super::*;

    const NOW: u64 = 1_800_000_000_000;

    fn elsewhere() -> (Elsewhere, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("dirac-{}", crate::util::random_id()));
        let host = Arc::new(crate::host::native::DirHost::new(dir.clone(), "test"));
        (Elsewhere::new(host, "slot"), dir)
    }

    fn receipt(event_id: &str, user: &str, kind: &str, at: u64) -> JoinedRoomUpdate {
        ephemeral(json!({
            "type": "m.receipt",
            "content": { event_id: { kind: { user: { "ts": at } } } },
        }))
    }

    fn ephemeral(event: serde_json::Value) -> JoinedRoomUpdate {
        JoinedRoomUpdate {
            ephemeral: vec![Raw::from_json(
                serde_json::value::to_raw_value(&event).unwrap(),
            )],
            ..Default::default()
        }
    }

    fn sent(sender: &str, at: u64, unsigned: serde_json::Value) -> JoinedRoomUpdate {
        let mut update = JoinedRoomUpdate::default();
        let event = json!({
            "type": "m.room.message", "event_id": "$sent", "sender": sender,
            "origin_server_ts": at, "unsigned": unsigned,
            "content": { "msgtype": "m.text", "body": "here" },
        });
        update.timeline.events = vec![TimelineEvent::from_plaintext(Raw::from_json(
            serde_json::value::to_raw_value(&event).unwrap(),
        ))];
        update
    }

    /// A receipt of the account's counts for ten minutes, unless this device
    /// wrote it, it is old, or it is someone else's.
    #[tokio::test]
    async fn a_receipt_this_device_did_not_write_shows_the_user_elsewhere() {
        let me = user_id!("@me:example.org");
        let room = room_id!("!hall:example.org");
        for kind in ["m.read", "m.read.private"] {
            let (elsewhere, dir) = elsewhere();
            let lately = |now| elsewhere.lately(room, false, now);
            elsewhere.take_at(me, room, &receipt("$a", "@you:example.org", kind, NOW), NOW);
            assert!(!lately(NOW), "someone else's");
            let old = NOW - RECENT.as_millis() as u64;
            elsewhere.take_at(me, room, &receipt("$a", me.as_str(), kind, old), NOW);
            assert!(!lately(NOW), "an old one, as a first sync brings it");
            let mine = OwnedEventId::try_from("$b").unwrap();
            elsewhere.reading(room, &mine, false).await;
            elsewhere.take_at(me, room, &receipt("$b", me.as_str(), kind, NOW), NOW);
            assert!(!lately(NOW), "this device's own");
            elsewhere.take_at(me, room, &receipt("$c", me.as_str(), kind, NOW), NOW);
            assert!(lately(NOW + 60_000));
            assert!(!elsewhere.lately(room_id!("!other:example.org"), false, NOW));
            assert!(!lately(NOW + RECENT.as_millis() as u64), "ten minutes on");
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// A message of the account's counts unless this device sent it.
    #[tokio::test]
    async fn a_message_sent_on_another_device_shows_the_user_there() {
        let me = user_id!("@me:example.org");
        let room = room_id!("!hall:example.org");
        let (elsewhere, dir) = elsewhere();
        elsewhere.take_at(
            me,
            room,
            &sent(me.as_str(), NOW, json!({ "transaction_id": "t1" })),
            NOW,
        );
        elsewhere.take_at(me, room, &sent("@you:example.org", NOW, json!({})), NOW);
        assert!(!elsewhere.lately(room, false, NOW));
        elsewhere.take_at(me, room, &sent(me.as_str(), NOW, json!({})), NOW);
        assert!(elsewhere.lately(room, false, NOW));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Typing counts while the notice stands, unless the user types here.
    #[tokio::test]
    async fn typing_on_another_device_shows_the_user_there_while_it_lasts() {
        let me = user_id!("@me:example.org");
        let room = room_id!("!hall:example.org");
        let typing = |users: &[&str]| {
            ephemeral(json!({ "type": "m.typing", "content": { "user_ids": users } }))
        };
        let (elsewhere, dir) = elsewhere();
        let now = now_ms();
        elsewhere.take_at(me, room, &typing(&["@you:example.org"]), now);
        assert!(!elsewhere.types_elsewhere(room, now));
        elsewhere.take_at(me, room, &typing(&[me.as_str()]), now);
        assert!(elsewhere.types_elsewhere(room, now));
        assert!(!elsewhere.types_elsewhere(room, now + TYPING_KEPT.as_millis() as u64));
        elsewhere.take_at(me, room, &typing(&[]), now);
        assert!(!elsewhere.types_elsewhere(room, now));
        elsewhere.typing_here(room);
        elsewhere.take_at(me, room, &typing(&[me.as_str()]), now);
        assert!(!elsewhere.types_elsewhere(room, now));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A process a push started knows the reads an earlier one wrote.
    #[tokio::test]
    async fn the_reads_written_here_outlast_the_process() {
        let room = room_id!("!hall:example.org");
        let (first, dir) = elsewhere();
        let mine = OwnedEventId::try_from("$b").unwrap();
        first.reading(room, &mine, true).await;
        let next = Elsewhere::new(first.host.clone(), "slot");
        assert!(!next.mine(&mine));
        next.load(&mut *next.loaded.lock().await).await;
        assert!(next.mine(&mine));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Another device's word, written while the pushed device waited and
    /// with less of its wait left than one round of asking, is found: the
    /// homeserver is asked at once and at the deadline.
    #[tokio::test]
    async fn a_word_written_late_in_a_short_wait_is_found() {
        use matrix_sdk::test_utils::{
            mocks::MatrixMockServer,
            wiremock::{
                Mock, ResponseTemplate,
                matchers::{method, path_regex},
            },
        };
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room = room_id!("!hall:example.org");
        let word = |events: Vec<&str>| {
            json!({ "rooms": { room.as_str(): {
                "at": now_ms(), "device": "THERE", "events": events,
            } } })
        };
        let path = || path_regex(r"/account_data/chat\.dirac\.in_front$");
        Mock::given(method("GET"))
            .and(path())
            .respond_with(ResponseTemplate::new(200).set_body_json(word(vec![])))
            .up_to_n_times(1)
            .with_priority(1)
            .mount(server.server())
            .await;
        Mock::given(method("GET"))
            .and(path())
            .respond_with(ResponseTemplate::new(200).set_body_json(word(vec!["$late"])))
            .with_priority(2)
            .mount(server.server())
            .await;
        let (elsewhere, dir) = elsewhere();
        let event = matrix_sdk::ruma::event_id!("$late");
        let started = Instant::now();
        let deadline = started + Duration::from_millis(150);
        assert!(
            elsewhere
                .in_front_elsewhere_by(&client, room, event, deadline)
                .await
        );
        let asked = server.server().received_requests().await.unwrap();
        let asked = asked
            .iter()
            .filter(|request| request.url.path().ends_with("chat.dirac.in_front"))
            .count();
        assert_eq!(asked, 2, "at once and at the deadline");

        // A word that never comes: no longer than one round past it.
        let other = matrix_sdk::ruma::event_id!("$never");
        let started = Instant::now();
        let deadline = started + Duration::from_millis(150);
        assert!(
            !elsewhere
                .in_front_elsewhere_by(&client, room, other, deadline)
                .await
        );
        assert!(started.elapsed() < Duration::from_millis(150 + 300 + 200));

        // Nor while the homeserver limits the rate of such reads.
        let count = async || server.server().received_requests().await.unwrap().len();
        let before = count().await;
        let mut limited = client.homeserver();
        limited.set_path(
            "/_matrix/client/v3/user/@example:localhost/account_data/chat.dirac.in_front",
        );
        let refusal = br#"{"errcode":"M_LIMIT_EXCEEDED","error":"Slow down"}"#;
        let long = Duration::from_secs(5);
        matrix_sdk::homeserver_answered(&limited, 429, refusal, Some(long));
        let started = Instant::now();
        let deadline = started + Duration::from_millis(150);
        assert!(
            !elsewhere
                .in_front_elsewhere_by(&client, room, event, deadline)
                .await
        );
        assert!(started.elapsed() < Duration::from_millis(150 + 300 + 200));
        // Nothing is asked once its time is over.
        let past = started - Duration::from_secs(1);
        assert!(
            !elsewhere
                .in_front_elsewhere_by(&client, room, event, past)
                .await
        );
        assert_eq!(count().await, before);
        let _ = std::fs::remove_dir_all(dir);
    }
}
