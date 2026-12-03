//! The call memberships of this device: the one key a call writes under,
//! what it may write there, and leaving what it wrote when a call ends
//! without its widget having left.
//!
//! A call of this device writes under one state key, the one Element Call
//! builds for the room's call from the account's user and device and the
//! room's version, and writes there only its own membership or the empty one
//! (`writable`). Before a membership goes to the homeserver it is recorded as
//! a write under way, and the event the homeserver made of it once it
//! answers. The record is kept by the host, outside the account's stores, so
//! that a sign-out whose leave ran out of time, which deletes those stores,
//! keeps it: the next start or sign-in of the account on this device finishes
//! the leave.
//!
//! A leave clears only what this device wrote: the membership the homeserver
//! holds under a recorded key, read just before, when it is an event the
//! record names, or, while a write's answer is missing, one of this user that
//! names this device. A room where nothing was written is never touched. A
//! write whose answer never came may still reach the homeserver later, so the
//! room is looked at again once such a write can no longer arrive.
//!
//! A room's membership has one owner at a time: the call that runs in it, or
//! the leave of the call that ended there. A call waits for a leave attempt
//! under way before it starts, and an attempt is never cut short here: a
//! clear the homeserver may still apply ends first, so it cannot land on the
//! membership of the call that comes next. A leave that has to wait to try
//! again gives way to a newer call in the room, whose own end leaves whatever
//! is left.

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use matrix_sdk::{
    BoxFuture, SendOutsideWasm, SyncOutsideWasm,
    deserialized_responses::RawAnySyncOrStrippedState,
    executor::spawn,
    ruma::{
        MilliSecondsSinceUnixEpoch, OwnedRoomId, RoomId,
        api::client::state::{
            get_state_event_for_key::{self, v3::StateEventFormat},
            send_state_event,
        },
        events::{AnyStateEventContent, StateEventType},
        serde::Raw,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::to_raw_value};
use tokio::sync::{OwnedMutexGuard, watch};

use super::Active;
use crate::{
    error::{Context, Result},
    host::Host,
};

/// The event type of the call memberships a call writes.
pub(crate) const MEMBERSHIP: &str = "org.matrix.msc3401.call.member";

/// The longest wait between two leave attempts.
const MOST_BETWEEN_ATTEMPTS: Duration = Duration::from_secs(60);
/// How long after it was sent a write whose answer never came may still
/// reach the homeserver: past the SDK's own request timeout and retries.
const WRITE_SETTLES: Duration = Duration::from_secs(120);
/// The most events of one key the record keeps.
const REMEMBERED_EVENTS: usize = 16;

/// The state key of this device's membership in the room's call, as Element
/// Call builds it: without the leading `_` only in the room versions of
/// MSC3757 and MSC3779, where the auth rules tie such a key to its user.
pub(crate) fn own_key(user_id: &str, device_id: &str, room_version: &str) -> String {
    let key = format!("{user_id}_{device_id}_m.call");
    let tied = ["org.matrix.msc3757", "org.matrix.msc3779"]
        .iter()
        .any(|prefix| {
            room_version.strip_prefix(prefix).is_some_and(|rest| {
                !rest
                    .chars()
                    .next()
                    .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
            })
        });
    if tied { key } else { format!("_{key}") }
}

/// Whether a call of this device may write `content` under its key `key`:
/// the empty membership it leaves with, or its own membership in the room's
/// call, as everyone reading it counts it (`call_members`), naming this
/// device and no other.
pub(crate) fn writable(content: &Value, user_id: &str, device_id: &str, key: &str) -> bool {
    let Some(object) = content.as_object() else {
        return false;
    };
    if object.is_empty() {
        return true;
    }
    let own = format!("{user_id}:{device_id}");
    if object
        .get("membershipID")
        .is_some_and(|id| id.as_str() != Some(own.as_str()))
    {
        return false;
    }
    let event = json!({
        "type": MEMBERSHIP,
        "sender": user_id,
        "state_key": key,
        "origin_server_ts": u64::from(MilliSecondsSinceUnixEpoch::now().0),
        "content": content,
    });
    matches!(
        super::call_members::call_devices(&[event], |_| true).as_slice(),
        [device] if device.user_id == user_id && device.device_id == device_id
    )
}

fn now_ms() -> u64 {
    u64::from(MilliSecondsSinceUnixEpoch::now().0)
}

/// What this device wrote under one key of a room.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct Written {
    pub room_id: String,
    pub key: String,
    /// The device the key is of.
    pub device_id: String,
    /// The events the homeserver made of the memberships written, newest
    /// last.
    pub events: Vec<String>,
    /// The writes sent whose answer did not come.
    pub unanswered: u32,
    /// When the last write was sent, in milliseconds.
    pub last_write: u64,
}

/// The record of what this device wrote, kept by the host for one user.
pub(crate) struct Record {
    host: Arc<dyn Host>,
    user_id: String,
    /// Serializes changes.
    turn: tokio::sync::Mutex<()>,
}

impl Record {
    pub(crate) fn new(host: Arc<dyn Host>, user_id: &str) -> Self {
        Self {
            host,
            user_id: user_id.to_owned(),
            turn: Default::default(),
        }
    }

    fn host_key(&self) -> String {
        format!("call-memberships/{}", self.user_id)
    }

    async fn load(&self) -> Result<Vec<Written>> {
        let stored = self
            .host
            .load(&self.host_key())
            .await
            .context("reading the call memberships written")?;
        Ok(stored
            .and_then(|json| serde_json::from_str(&json).ok())
            .unwrap_or_default())
    }

    async fn change(&self, change: impl FnOnce(&mut Vec<Written>)) -> Result<()> {
        let _turn = self.turn.lock().await;
        let mut written = self.load().await?;
        let before = written.clone();
        change(&mut written);
        if written == before {
            return Ok(());
        }
        let key = self.host_key();
        if written.is_empty() {
            self.host.remove(&key).await
        } else {
            let json = serde_json::to_string(&written).context("recording a call membership")?;
            self.host.save(&key, &json).await
        }
        .context("recording a call membership")
    }

    /// Records a membership write about to be sent.
    pub(crate) async fn writing(&self, room_id: &RoomId, key: &str, device_id: &str) -> Result<()> {
        self.change(|written| {
            let at = now_ms();
            match written
                .iter_mut()
                .find(|w| w.room_id == room_id.as_str() && w.key == key)
            {
                Some(entry) => {
                    entry.unanswered = entry.unanswered.saturating_add(1);
                    entry.last_write = at;
                }
                None => written.push(Written {
                    room_id: room_id.to_string(),
                    key: key.to_owned(),
                    device_id: device_id.to_owned(),
                    events: Vec::new(),
                    unanswered: 1,
                    last_write: at,
                }),
            }
        })
        .await
    }

    /// Records the event the homeserver made of a membership write.
    pub(crate) async fn wrote(&self, room_id: &RoomId, key: &str, event_id: &str) -> Result<()> {
        self.change(|written| {
            if let Some(entry) = written
                .iter_mut()
                .find(|w| w.room_id == room_id.as_str() && w.key == key)
            {
                entry.unanswered = entry.unanswered.saturating_sub(1);
                if !entry.events.iter().any(|e| e == event_id) {
                    entry.events.push(event_id.to_owned());
                    if entry.events.len() > REMEMBERED_EVENTS {
                        entry.events.remove(0);
                    }
                }
            }
        })
        .await
    }

    /// What was written in a room, or in every room.
    async fn written(&self, room_id: Option<&RoomId>) -> Result<Vec<Written>> {
        Ok(self
            .load()
            .await?
            .into_iter()
            .filter(|w| room_id.is_none_or(|room| w.room_id == room.as_str()))
            .collect())
    }

    /// Forgets what a leave found gone, unless more was written since.
    async fn forget(&self, seen: &Written) -> Result<()> {
        self.change(|written| written.retain(|w| w != seen)).await
    }
}

/// A membership the homeserver holds: the event, or only its content when
/// the homeserver does not give events.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Held {
    pub event_id: Option<String>,
    pub sender: Option<String>,
    pub content: Value,
}

impl Held {
    /// From the homeserver's answer to a read asking for the event.
    fn from_answer(answer: Value) -> Self {
        if answer.get("event_id").is_some() && answer.get("content").is_some_and(Value::is_object) {
            let text = |field: &str| answer.get(field).and_then(Value::as_str).map(str::to_owned);
            Self {
                event_id: text("event_id"),
                sender: text("sender"),
                content: answer["content"].clone(),
            }
        } else {
            Self {
                content: answer,
                ..Self::default()
            }
        }
    }
}

/// Whether the membership held under a key is one this device wrote: an
/// event the record names, or, while a write of it is unanswered, a
/// membership of this user that names the key's device.
fn ours(held: &Held, written: &Written, user_id: &str) -> bool {
    if !held.content.as_object().is_some_and(|c| !c.is_empty()) {
        return false;
    }
    if held
        .event_id
        .as_ref()
        .is_some_and(|id| written.events.contains(id))
    {
        return true;
    }
    written.unanswered > 0
        && held.sender.as_deref() == Some(user_id)
        && held.content.get("device_id").and_then(Value::as_str) == Some(written.device_id.as_str())
}

/// Who owns this device's membership in each room, and what it wrote.
pub(crate) struct Memberships {
    rooms: Mutex<HashMap<OwnedRoomId, Arc<Slot>>>,
    /// The calls running and the leaves under way, for whoever has to wait
    /// for them to end.
    busy: Busy,
    pub(crate) record: Arc<Record>,
}

#[derive(Default)]
struct Slot {
    lock: Arc<tokio::sync::Mutex<()>>,
    /// Counts the owners the room had: an owner that is no longer the
    /// newest gives way.
    generation: AtomicU64,
}

/// The ownership of the device's membership in one room.
pub(crate) struct Owner {
    room_id: OwnedRoomId,
    slot: Arc<Slot>,
    generation: u64,
    guard: Option<OwnedMutexGuard<()>>,
    _busy: Working,
}

impl Owner {
    pub(crate) fn room_id(&self) -> &RoomId {
        &self.room_id
    }

    /// Whether a newer owner took the room.
    fn superseded(&self) -> bool {
        self.slot.generation.load(Ordering::SeqCst) != self.generation
    }

    /// Gives up the room's lock while waiting to try again.
    fn release(&mut self) {
        self.guard.take();
    }

    /// Takes the room's lock again: false if a newer owner took the room
    /// meanwhile.
    async fn reacquire(&mut self) -> bool {
        if self.superseded() {
            return false;
        }
        if self.guard.is_none() {
            self.guard = Some(self.slot.lock.clone().lock_owned().await);
        }
        !self.superseded()
    }
}

/// A count of what is under way, that can be waited on.
#[derive(Clone)]
struct Busy(Arc<watch::Sender<usize>>);

impl Default for Busy {
    fn default() -> Self {
        Self(Arc::new(watch::channel(0).0))
    }
}

/// One thing under way, for as long as it lives.
struct Working(Busy);

impl Busy {
    fn start(&self) -> Working {
        self.0.send_modify(|count| *count += 1);
        Working(self.clone())
    }
}

impl Drop for Working {
    fn drop(&mut self) {
        self.0.0.send_modify(|count| *count -= 1);
    }
}

impl Memberships {
    pub(crate) fn new(record: Record) -> Self {
        Self {
            rooms: Mutex::default(),
            busy: Busy::default(),
            record: Arc::new(record),
        }
    }

    fn slot(&self, room_id: &RoomId) -> Arc<Slot> {
        self.rooms
            .lock()
            .unwrap()
            .entry(room_id.to_owned())
            .or_default()
            .clone()
    }

    /// Takes the room's membership for a new owner: waits for a leave
    /// attempt under way there, and makes any leave that waits to try again
    /// give way.
    pub(crate) async fn take(&self, room_id: &RoomId) -> Owner {
        let busy = self.busy.start();
        let slot = self.slot(room_id);
        let guard = slot.lock.clone().lock_owned().await;
        let generation = slot.generation.fetch_add(1, Ordering::SeqCst) + 1;
        Owner {
            room_id: room_id.to_owned(),
            slot,
            generation,
            guard: Some(guard),
            _busy: busy,
        }
    }

    /// Waits, `patience` at most, until no call runs and no leave is under
    /// way. Says whether that happened.
    pub(crate) async fn settled(&self, patience: Duration) -> bool {
        let mut busy = self.busy.0.subscribe();
        matrix_sdk::timeout::timeout(busy.wait_for(|count| *count == 0), patience)
            .await
            .is_ok_and(|waited| waited.is_ok())
    }
}

/// What a leave needs of the homeserver.
pub(crate) trait Homeserver: SendOutsideWasm + SyncOutsideWasm + 'static {
    /// The membership the homeserver holds under a key, if any.
    fn held(
        &self,
        room_id: &RoomId,
        key: &str,
    ) -> impl Future<Output = Result<Option<Held>>> + SendOutsideWasm;
    /// Writes the empty membership under a key.
    fn clear(
        &self,
        room_id: &RoomId,
        key: &str,
    ) -> impl Future<Output = Result<()>> + SendOutsideWasm;
}

/// Leaves what this device wrote in the room unless a newer owner took it,
/// trying again while the homeserver cannot be reached and the account is
/// there. What was written is forgotten once the homeserver holds none of it
/// and no write of it can still arrive.
pub(crate) async fn leave<H: Homeserver>(
    homeserver: Weak<H>,
    record: Arc<Record>,
    mut owner: Owner,
    pause: impl Fn(Duration) -> BoxFuture<'static, ()>,
) {
    let mut wait = Duration::from_secs(1);
    loop {
        if !owner.reacquire().await {
            return;
        }
        let Some(homeserver) = homeserver.upgrade() else {
            return;
        };
        // Never under a timeout of its own: a clear dropped here could still
        // reach the homeserver after the next call in the room wrote.
        let attempt = async {
            let mut settling = None;
            for written in record.written(Some(owner.room_id())).await? {
                if let Some(held) = homeserver.held(owner.room_id(), &written.key).await?
                    && ours(&held, &written, &record.user_id)
                {
                    homeserver.clear(owner.room_id(), &written.key).await?;
                }
                let settles = written.last_write + WRITE_SETTLES.as_millis() as u64;
                if written.unanswered > 0 && now_ms() < settles {
                    // A write may still arrive: looked at again then.
                    settling = settling.max(Some(settles - now_ms()));
                } else {
                    record.forget(&written).await?;
                }
            }
            Result::Ok(settling)
        };
        let next = match attempt.await {
            Ok(None) => return,
            Ok(Some(settling)) => Duration::from_millis(settling),
            Err(error) => {
                tracing::warn!(room = %owner.room_id(), %error, "could not leave a call; trying again");
                let next = wait;
                wait = (wait * 2).min(MOST_BETWEEN_ATTEMPTS);
                next
            }
        };
        drop(homeserver);
        owner.release();
        pause(next).await;
    }
}

impl Homeserver for Active {
    async fn held(&self, room_id: &RoomId, key: &str) -> Result<Option<Held>> {
        let mut request = get_state_event_for_key::v3::Request::new(
            room_id.to_owned(),
            StateEventType::from(MEMBERSHIP),
            key.to_owned(),
        );
        request.format = StateEventFormat::Event;
        let answer = match self.client.send(request).await {
            Ok(response) => serde_json::from_str::<Value>(response.event_or_content.get())
                .context("reading a call membership")?,
            Err(error)
                if error.client_api_error_kind()
                    == Some(&matrix_sdk::ruma::api::error::ErrorKind::NotFound) =>
            {
                return Ok(None);
            }
            Err(error) => return Err(error).context("reading a call membership"),
        };
        let mut held = Held::from_answer(answer);
        if held.event_id.is_none() {
            // A homeserver that gives only the content: the event is the
            // stored one when that has the same content.
            if let Some(stored) = self.stored_membership(room_id, key).await
                && stored.content == held.content
            {
                held = stored;
            }
        }
        Ok(Some(held))
    }

    async fn clear(&self, room_id: &RoomId, key: &str) -> Result<()> {
        let empty: Raw<AnyStateEventContent> =
            Raw::from_json(to_raw_value(&json!({})).context("an empty membership")?);
        let request = send_state_event::v3::Request::new_raw(
            room_id.to_owned(),
            StateEventType::from(MEMBERSHIP),
            key.to_owned(),
            empty,
        );
        self.client.send(request).await.context("leaving a call")?;
        Ok(())
    }
}

fn pause(wait: Duration) -> BoxFuture<'static, ()> {
    Box::pin(matrix_sdk::sleep::sleep(wait))
}

impl Active {
    /// The membership under a key as the sync last had it.
    async fn stored_membership(&self, room_id: &RoomId, key: &str) -> Option<Held> {
        let room = self.client.get_room(room_id)?;
        let stored = room
            .get_state_event(StateEventType::from(MEMBERSHIP), key)
            .await
            .ok()??;
        let RawAnySyncOrStrippedState::Sync(raw) = stored else {
            return None;
        };
        let event: Value = serde_json::from_str(raw.json().get()).ok()?;
        Some(Held::from_answer(event))
    }

    /// This device's ID.
    pub(crate) fn device_id(&self) -> String {
        self.client
            .device_id()
            .map(ToString::to_string)
            .unwrap_or_default()
    }

    /// The key of this device's membership in a room's call.
    pub(crate) fn own_call_key(&self, room: &matrix_sdk::Room) -> Option<String> {
        let device_id = self.client.device_id()?;
        let version = room.version().map(|v| v.to_string()).unwrap_or_default();
        Some(own_key(self.user_id.as_str(), device_id.as_str(), &version))
    }

    /// Leaves the room in the background, for a call that ended there. The
    /// leave goes on while the account is there.
    pub(crate) fn leave_in_background(self: &Arc<Self>, owner: Owner) {
        spawn(leave(
            Arc::downgrade(self),
            self.memberships.record.clone(),
            owner,
            pause,
        ));
    }

    /// Leaves what an earlier run of the app, or an earlier session of the
    /// account on this device, left behind.
    pub(crate) async fn leave_recorded(self: Arc<Self>) {
        let Ok(written) = self.memberships.record.written(None).await else {
            return;
        };
        let rooms: std::collections::BTreeSet<String> =
            written.into_iter().map(|w| w.room_id).collect();
        for room_id in rooms {
            let Ok(room_id) = OwnedRoomId::try_from(room_id) else {
                continue;
            };
            let owner = self.memberships.take(&room_id).await;
            self.leave_in_background(owner);
        }
    }

    /// Ends the call this device runs, if any, and waits `patience` at most
    /// for every leave to be made: before the session ends or the backend
    /// stops. What is not left by then stays recorded for the next start or
    /// sign-in.
    pub(crate) async fn end_calls(&self, patience: Duration) {
        self.calls.end();
        if !self.memberships.settled(patience).await {
            tracing::warn!("a call was not left in time; the next start leaves it");
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{collections::BTreeMap, sync::Mutex as StdMutex};

    use dirac_protocol::{Capability, HostKind};
    use matrix_sdk::{async_trait, ruma::room_id};

    use super::*;

    const ME: &str = "@alice:example.org";
    const DEVICE: &str = "ALICEDEVICE";

    /// A host that keeps its values in memory.
    #[derive(Default)]
    struct MemoryHost(StdMutex<BTreeMap<String, String>>);

    #[async_trait]
    impl Host for MemoryHost {
        fn kind(&self) -> HostKind {
            HostKind::Native
        }
        fn capabilities(&self) -> Vec<Capability> {
            Vec::new()
        }
        fn device_name(&self) -> String {
            "test".to_owned()
        }
        fn store_location(&self, slot: &str) -> String {
            slot.to_owned()
        }
        async fn delete_stores(&self, _: &str) -> std::result::Result<(), String> {
            Ok(())
        }
        async fn load(&self, key: &str) -> std::result::Result<Option<String>, String> {
            Ok(self.0.lock().unwrap().get(key).cloned())
        }
        async fn save(&self, key: &str, value: &str) -> std::result::Result<(), String> {
            self.0
                .lock()
                .unwrap()
                .insert(key.to_owned(), value.to_owned());
            Ok(())
        }
        async fn remove(&self, key: &str) -> std::result::Result<(), String> {
            self.0.lock().unwrap().remove(key);
            Ok(())
        }
    }

    /// A homeserver that holds memberships by key, and fails `failing`
    /// requests before it answers again.
    #[derive(Default)]
    struct Fake {
        held: StdMutex<BTreeMap<String, Held>>,
        failing: StdMutex<usize>,
        reads: StdMutex<usize>,
        clears: StdMutex<Vec<String>>,
        /// Holds every clear until it is told to go on.
        gate: StdMutex<Option<Arc<tokio::sync::Semaphore>>>,
    }

    impl Fake {
        fn fail(&self) -> Result<()> {
            let mut failing = self.failing.lock().unwrap();
            if *failing > 0 {
                *failing -= 1;
                return Err(dirac_protocol::BackendError::internal("offline"));
            }
            Ok(())
        }

        fn hold(&self, key: &str, event_id: &str, sender: &str, device: &str) {
            self.held.lock().unwrap().insert(
                key.to_owned(),
                Held {
                    event_id: Some(event_id.to_owned()),
                    sender: Some(sender.to_owned()),
                    content: json!({ "application": "m.call", "device_id": device }),
                },
            );
        }

        fn holds(&self, key: &str) -> bool {
            self.held
                .lock()
                .unwrap()
                .get(key)
                .is_some_and(|held| held.content != json!({}))
        }
    }

    impl Homeserver for Fake {
        async fn held(&self, _: &RoomId, key: &str) -> Result<Option<Held>> {
            self.fail()?;
            *self.reads.lock().unwrap() += 1;
            Ok(self.held.lock().unwrap().get(key).cloned())
        }

        async fn clear(&self, _: &RoomId, key: &str) -> Result<()> {
            let gate = self.gate.lock().unwrap().clone();
            if let Some(gate) = gate {
                let _ = gate.acquire().await.unwrap();
            }
            self.fail()?;
            self.held.lock().unwrap().insert(
                key.to_owned(),
                Held {
                    content: json!({}),
                    ..Held::default()
                },
            );
            self.clears.lock().unwrap().push(key.to_owned());
            Ok(())
        }
    }

    fn key() -> String {
        own_key(ME, DEVICE, "11")
    }

    fn record(host: &Arc<MemoryHost>) -> Arc<Record> {
        Arc::new(Record::new(host.clone(), ME))
    }

    fn no_pause(_: Duration) -> BoxFuture<'static, ()> {
        Box::pin(tokio::task::yield_now())
    }

    fn room() -> &'static RoomId {
        room_id!("!call:example.org")
    }

    /// A record of one answered write of `$joined`.
    async fn joined(host: &Arc<MemoryHost>) -> Arc<Record> {
        let record = record(host);
        record.writing(room(), &key(), DEVICE).await.unwrap();
        record.wrote(room(), &key(), "$joined").await.unwrap();
        record
    }

    #[test]
    fn a_device_has_one_key_per_call_as_element_call_writes_it() {
        assert_eq!(
            own_key(ME, DEVICE, "11"),
            "_@alice:example.org_ALICEDEVICE_m.call"
        );
        assert_eq!(
            own_key(ME, DEVICE, "org.matrix.msc3757.11"),
            "@alice:example.org_ALICEDEVICE_m.call"
        );
        assert_eq!(
            own_key(ME, DEVICE, "org.matrix.msc3779"),
            "@alice:example.org_ALICEDEVICE_m.call"
        );
        // Only the version itself, as a word.
        assert_eq!(
            own_key(ME, DEVICE, "org.matrix.msc37570"),
            "_@alice:example.org_ALICEDEVICE_m.call"
        );
    }

    #[test]
    fn a_call_writes_only_its_own_membership_or_the_empty_one() {
        let own = json!({
            "application": "m.call", "call_id": "", "scope": "m.room",
            "device_id": DEVICE, "membershipID": format!("{ME}:{DEVICE}"),
            "expires": 14_400_000,
            "focus_active": { "type": "livekit", "focus_selection": "multi_sfu" },
            "foci_preferred": [],
        });
        let key = key();
        assert!(writable(&own, ME, DEVICE, &key));
        assert!(writable(&json!({}), ME, DEVICE, &key));
        let with = |field: &str, value: Value| {
            let mut content = own.clone();
            content[field] = value;
            content
        };
        for refused in [
            with("device_id", json!("OTHERDEVICE")),
            with("membershipID", json!("@bob:example.org:BOBDEVICE")),
            with("call_id", json!("elsewhere")),
            with("scope", json!("m.user")),
            with("application", json!("m.game")),
            json!({ "memberships": [] }),
            json!("text"),
        ] {
            assert!(!writable(&refused, ME, DEVICE, &key), "{refused}");
        }
        // Under a key of another device, its own content is not its own.
        assert!(!writable(&own, ME, DEVICE, &own_key(ME, "OTHER", "11")));
    }

    #[tokio::test]
    async fn a_call_that_wrote_nothing_leaves_nothing() {
        let fake = Arc::new(Fake::default());
        fake.hold(&key(), "$someone", ME, DEVICE);
        let host = Arc::new(MemoryHost::default());
        let memberships = Memberships::new(Record::new(host.clone(), ME));
        let owner = memberships.take(room()).await;
        leave(Arc::downgrade(&fake), record(&host), owner, no_pause).await;
        assert_eq!(*fake.reads.lock().unwrap(), 0);
        assert!(fake.clears.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_leave_clears_only_the_events_this_device_wrote() {
        let host = Arc::new(MemoryHost::default());
        let record = joined(&host).await;
        let memberships = Memberships::new(Record::new(host.clone(), ME));
        // What it wrote.
        let fake = Arc::new(Fake::default());
        fake.hold(&key(), "$joined", ME, DEVICE);
        leave(
            Arc::downgrade(&fake),
            record.clone(),
            memberships.take(room()).await,
            no_pause,
        )
        .await;
        assert_eq!(*fake.clears.lock().unwrap(), vec![key()]);
        assert!(record.written(None).await.unwrap().is_empty());
        // What someone else wrote under its key since, or before: never.
        let record = joined(&host).await;
        let fake = Arc::new(Fake::default());
        fake.hold(&key(), "$forged", "@mallory:example.org", DEVICE);
        leave(
            Arc::downgrade(&fake),
            record.clone(),
            memberships.take(room()).await,
            no_pause,
        )
        .await;
        assert!(fake.clears.lock().unwrap().is_empty());
        assert!(fake.holds(&key()));
        assert!(record.written(None).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_write_whose_answer_never_came_is_left_and_looked_at_again() {
        let host = Arc::new(MemoryHost::default());
        let record = record(&host);
        record.writing(room(), &key(), DEVICE).await.unwrap();
        // Its event is not known: a membership of this device under the key
        // is taken for it.
        let fake = Arc::new(Fake::default());
        fake.hold(&key(), "$unknown", ME, DEVICE);
        let memberships = Memberships::new(Record::new(host.clone(), ME));
        let waits = Arc::new(StdMutex::new(Vec::new()));
        let (late, waited, kept) = (fake.clone(), waits.clone(), host.clone());
        let pause = move |wait: Duration| -> BoxFuture<'static, ()> {
            let (late, waited, kept) = (late.clone(), waited.clone(), kept.clone());
            Box::pin(async move {
                waited.lock().unwrap().push(wait);
                // The write reaches the homeserver after the clear, and then
                // the time it could still arrive in is over.
                late.hold(&key(), "$late", ME, DEVICE);
                let record = Record::new(kept, ME);
                let mut written = record.written(None).await.unwrap();
                written[0].last_write = 0;
                let json = serde_json::to_string(&written).unwrap();
                record.host.save(&record.host_key(), &json).await.unwrap();
            })
        };
        leave(
            Arc::downgrade(&fake),
            record.clone(),
            memberships.take(room()).await,
            pause,
        )
        .await;
        assert_eq!(*fake.clears.lock().unwrap(), vec![key(), key()]);
        assert!(!fake.holds(&key()));
        let waits = waits.lock().unwrap().clone();
        assert_eq!(waits.len(), 1);
        assert!(waits[0] <= WRITE_SETTLES && waits[0] > WRITE_SETTLES / 2);
        assert!(record.written(None).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn what_was_written_outlives_the_session_and_is_kept_per_user() {
        let host = Arc::new(MemoryHost::default());
        joined(&host).await;
        // A sign-out deletes the account's stores, not the host's record: the
        // next session of the user finds it, another user does not.
        assert_eq!(record(&host).written(Some(room())).await.unwrap().len(), 1);
        let other = Record::new(host.clone(), "@bob:example.org");
        assert!(other.written(None).await.unwrap().is_empty());
        let fake = Arc::new(Fake::default());
        fake.hold(&key(), "$joined", ME, DEVICE);
        let memberships = Memberships::new(Record::new(host.clone(), ME));
        leave(
            Arc::downgrade(&fake),
            record(&host),
            memberships.take(room()).await,
            no_pause,
        )
        .await;
        assert!(!fake.holds(&key()));
        assert_eq!(
            host.load(&format!("call-memberships/{ME}")).await.unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn a_leave_the_homeserver_did_not_take_is_tried_again() {
        let host = Arc::new(MemoryHost::default());
        let record = joined(&host).await;
        let fake = Arc::new(Fake::default());
        fake.hold(&key(), "$joined", ME, DEVICE);
        *fake.failing.lock().unwrap() = 3;
        let memberships = Memberships::new(Record::new(host.clone(), ME));
        leave(
            Arc::downgrade(&fake),
            record.clone(),
            memberships.take(room()).await,
            no_pause,
        )
        .await;
        assert!(!fake.holds(&key()));
        assert!(record.written(None).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_clear_under_way_ends_before_the_next_call_in_the_room_starts() {
        let host = Arc::new(MemoryHost::default());
        let record = joined(&host).await;
        let fake = Arc::new(Fake::default());
        fake.hold(&key(), "$joined", ME, DEVICE);
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        *fake.gate.lock().unwrap() = Some(gate.clone());
        let memberships = Arc::new(Memberships::new(Record::new(host.clone(), ME)));
        let owner = memberships.take(room()).await;
        let leaving = tokio::spawn(leave(Arc::downgrade(&fake), record, owner, no_pause));
        let taking = memberships.clone();
        let mut newer =
            tokio::spawn(async move { taking.take(room_id!("!call:example.org")).await });
        // However long the homeserver takes, the clear is not dropped and the
        // room stays the leave's.
        tokio::time::pause();
        tokio::time::sleep(Duration::from_secs(600)).await;
        assert!(futures_util::poll!(&mut newer).is_pending());
        assert!(fake.clears.lock().unwrap().is_empty());
        gate.add_permits(1);
        leaving.await.unwrap();
        newer.await.unwrap();
        assert_eq!(*fake.clears.lock().unwrap(), vec![key()]);
    }

    #[tokio::test]
    async fn a_leave_waiting_to_try_again_gives_way_to_a_newer_call() {
        let host = Arc::new(MemoryHost::default());
        let record = joined(&host).await;
        let fake = Arc::new(Fake::default());
        fake.hold(&key(), "$joined", ME, DEVICE);
        *fake.failing.lock().unwrap() = 1;
        let memberships = Arc::new(Memberships::new(Record::new(host.clone(), ME)));
        let owner = memberships.take(room()).await;
        // The newer call takes the room while the leave waits.
        let (paused, mut resume) = tokio::sync::mpsc::unbounded_channel::<()>();
        let newer = Arc::new(tokio::sync::Mutex::new(None));
        let (taking, taken) = (memberships.clone(), newer.clone());
        let pause = move |_: Duration| -> BoxFuture<'static, ()> {
            let (taking, taken, paused) = (taking.clone(), taken.clone(), paused.clone());
            Box::pin(async move {
                *taken.lock().await = Some(taking.take(room_id!("!call:example.org")).await);
                let _ = paused.send(());
            })
        };
        leave(Arc::downgrade(&fake), record.clone(), owner, pause).await;
        resume.recv().await.unwrap();
        assert!(
            fake.clears.lock().unwrap().is_empty(),
            "the newer call's membership stays"
        );
        assert_eq!(
            record.written(None).await.unwrap().len(),
            1,
            "and what was written stays recorded"
        );
        assert!(newer.lock().await.is_some());
    }

    #[tokio::test]
    async fn a_call_waits_for_the_leave_under_way_in_its_room() {
        let memberships = Arc::new(Memberships::new(Record::new(
            Arc::new(MemoryHost::default()),
            ME,
        )));
        let leaving = memberships.take(room()).await;
        let taking = memberships.clone();
        let mut newer =
            tokio::spawn(async move { taking.take(room_id!("!call:example.org")).await });
        tokio::task::yield_now().await;
        assert!(
            futures_util::poll!(&mut newer).is_pending(),
            "the room is the leave's until it is done"
        );
        drop(leaving);
        let newer = newer.await.unwrap();
        assert!(!newer.superseded());
        // Another room never waits.
        let _other = memberships.take(room_id!("!other:example.org")).await;
    }

    #[tokio::test]
    async fn waiting_for_calls_and_leaves_to_end_is_bounded() {
        let memberships = Memberships::new(Record::new(Arc::new(MemoryHost::default()), ME));
        assert!(memberships.settled(Duration::from_millis(10)).await);
        let owner = memberships.take(room()).await;
        assert!(!memberships.settled(Duration::from_millis(50)).await);
        drop(owner);
        assert!(memberships.settled(Duration::from_millis(50)).await);
    }
}
