//! The call memberships of this device: the one key a call writes under,
//! what it may write there, and leaving it when a call ends without its
//! widget having left.
//!
//! A call of this device writes under one state key, the one Element Call
//! builds for the room's call from the account's user and device and the
//! room's version, and writes there only its own membership or the empty one
//! (`writable`), and only over what this device may replace (`may_replace`):
//! a key of this device can also read as the key of another device of the
//! user. Right before a membership goes to the homeserver, the room, the
//! device, the exact key and the time are recorded; what became of the write
//! is not, since no answer, or its absence, says for sure whether it landed.
//! The record is kept by the host, outside the account's stores, one per
//! user, named by a hash of the user ID, so that its name has one length on
//! every host: a sign-out whose leave ran out of time, which deletes those
//! stores, keeps it, and the next start or sign-in of the account finishes
//! the leave. Every change to it, by any backend over the host's storage,
//! is one step of the host's (`Host::update`): a browser's tabs may each run
//! one. A record that cannot be read is never written over.
//!
//! A leave, when a call ended and at every start, looks at each key this
//! device recorded in the room. When the homeserver holds a membership
//! there that names this user and device, it writes the empty one. Nothing
//! else is evidence: no event ID or content is compared. A write cannot land
//! later than [`WRITE_SETTLES`] after it was recorded: the call's driver
//! gives up a request it took longer than nine seconds over, its own retries
//! included (SDK `widget::REQUEST_DEADLINE`). So a room is looked at again
//! until a look made past that time, and the entry goes with the first such
//! look that leaves nothing of it there: the last time its membership can
//! be live is then past. A room where nothing was written is never touched.
//!
//! The keys an earlier device of the same user on this host recorded are
//! left to that device's own delayed leave, or to the membership running
//! out: they are cleared only once that device's session ended here (its
//! sign-out marks them) and the membership held is that user's, as the
//! sender of the event in the room's full state says, and names that
//! device. A read of one key is never taken for an event: a homeserver may
//! give only the content there, and content can hold anything.
//!
//! A room's membership has one owner at a time: the call that runs in it, or
//! the leave of the call that ended there. A call reserves its room as it
//! starts, before it waits for anything, and a leave neither starts nor
//! clears in a reserved room. A call waits for a leave attempt under way
//! before it starts, and an attempt is never cut short here. A leave that has
//! to wait to try again gives way to a newer call in the room, whose own end
//! leaves whatever is left.
//!
//! A clear whose answer is lost may still be applied by the homeserver after
//! the next call in the room joined. That call's membership is then gone
//! until Element Call writes it again, which it does when a state update
//! shows it missing and its write succeeds: how long that takes has no
//! bound.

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
    executor::spawn,
    ruma::{
        MilliSecondsSinceUnixEpoch, OwnedRoomId, RoomId,
        api::client::state::{get_state_event_for_key, get_state_events, send_state_event},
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
    host::{Host, Update},
};

/// The event type of the call memberships a call writes.
pub(crate) const MEMBERSHIP: &str = "org.matrix.msc3401.call.member";

/// The longest wait between two leave attempts.
const MOST_BETWEEN_ATTEMPTS: Duration = Duration::from_secs(60);
/// The longest while the homeserver refuses (403): the account is no longer
/// in the room, and can leave the call there only once it is again.
const MOST_BETWEEN_REFUSALS: Duration = Duration::from_secs(60 * 60);
/// How long after it was recorded a write may still land: past the call
/// driver's deadline for a request (nine seconds), with room for a
/// homeserver that takes a request in late.
const WRITE_SETTLES: Duration = Duration::from_secs(120);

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
/// device and no other, with its member ID.
pub(crate) fn writable(content: &Value, user_id: &str, device_id: &str, key: &str) -> bool {
    let Some(object) = content.as_object() else {
        return false;
    };
    if object.is_empty() {
        return true;
    }
    let own = format!("{user_id}:{device_id}");
    if object.get("membershipID").and_then(Value::as_str) != Some(own.as_str()) {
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

/// Whether a call of this device may write under its key over what the
/// homeserver holds there: nothing, the empty membership, or a membership
/// of this user naming this device. A key of this device can also read as
/// the key of another device of the user (`@u_D_m.call` is the short key of
/// a device `D_m.call`): what that device wrote there is never replaced.
pub(crate) fn may_replace(held: Option<&Held>, user_id: &str, device_id: &str) -> bool {
    let Some(held) = held else {
        return true;
    };
    let Some(content) = held.content.as_object() else {
        return false;
    };
    content.is_empty()
        || (held
            .sender
            .as_deref()
            .is_none_or(|sender| sender == user_id)
            && content.get("device_id").and_then(Value::as_str) == Some(device_id))
}

use crate::util::now_ms;

/// A key a device of the user wrote its membership under, in a room.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Entry {
    pub room_id: String,
    pub device_id: String,
    /// The exact state key written.
    pub key: String,
    /// When the last write was sent, in milliseconds.
    pub sent: u64,
    /// Whether the device's session ended on this host.
    #[serde(default)]
    pub ended: bool,
}

/// The record of the keys the user's devices on this host wrote their
/// memberships under, kept by the host.
pub(crate) struct Record {
    host: Arc<dyn Host>,
    user_id: String,
    device_id: String,
}

/// The host key of a user's record: the same length for every user, within
/// what every host can name a file.
fn record_key(user_id: &str) -> String {
    use sha2::Digest;
    format!(
        "call-memberships/{}",
        sha2::Sha256::digest(user_id.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    )
}

/// A user's record as the host keeps it: `Err` when it is there and cannot
/// be read, which is never taken for an empty one.
fn decode(stored: Option<&str>) -> std::result::Result<Vec<Entry>, String> {
    match stored {
        None => Ok(Vec::new()),
        Some(json) => serde_json::from_str(json)
            .map_err(|error| format!("the call memberships written cannot be read: {error}")),
    }
}

/// A user's record as the host keeps it.
async fn load(host: &dyn Host, user_id: &str) -> Result<Vec<Entry>> {
    let stored = host
        .load(&record_key(user_id))
        .await
        .context("reading the call memberships written")?;
    decode(stored.as_deref()).map_err(dirac_protocol::BackendError::internal)
}

/// Changes a user's record, in one step of the host's: nothing else changes
/// it in between, from this backend or another over the same storage. A
/// record that cannot be read stays as it is, and the change fails.
async fn change(
    host: &dyn Host,
    user_id: &str,
    change: impl FnOnce(&mut Vec<Entry>) + SendOutsideWasm + 'static,
) -> Result<()> {
    let unreadable: Arc<Mutex<Option<String>>> = Arc::default();
    let found = unreadable.clone();
    host.update(
        &record_key(user_id),
        Box::new(move |stored| {
            let mut entries = match decode(stored.as_deref()) {
                Ok(entries) => entries,
                Err(error) => {
                    *found.lock().unwrap() = Some(error);
                    return Update::Keep;
                }
            };
            let before = entries.clone();
            change(&mut entries);
            if entries == before {
                Update::Keep
            } else if entries.is_empty() {
                Update::Remove
            } else {
                match serde_json::to_string(&entries) {
                    Ok(json) => Update::Set(json),
                    Err(error) => {
                        *found.lock().unwrap() = Some(error.to_string());
                        Update::Keep
                    }
                }
            }
        }),
    )
    .await
    .context("recording a call membership")?;
    match unreadable.lock().unwrap().take() {
        Some(error) => Err(dirac_protocol::BackendError::internal(error)),
        None => Ok(()),
    }
}

/// Marks a device's entries as of a session that ended here: a later
/// sign-in of the user may then clear them.
pub(crate) async fn mark_ended(host: &dyn Host, user_id: &str, device_id: &str) -> Result<()> {
    let device_id = device_id.to_owned();
    change(host, user_id, move |entries| {
        for entry in entries.iter_mut().filter(|e| e.device_id == device_id) {
            entry.ended = true;
        }
    })
    .await
}

impl Record {
    pub(crate) fn new(host: Arc<dyn Host>, user_id: &str, device_id: &str) -> Self {
        Self {
            host,
            user_id: user_id.to_owned(),
            device_id: device_id.to_owned(),
        }
    }

    /// Records a membership write of this device about to be sent under
    /// `key`.
    pub(crate) async fn writing(&self, room_id: &RoomId, key: &str) -> Result<()> {
        let device_id = self.device_id.clone();
        let (room_id, key) = (room_id.to_owned(), key.to_owned());
        change(self.host.as_ref(), &self.user_id, move |entries| {
            entries.retain(|e| !(e.room_id == room_id.as_str() && e.key == key));
            entries.push(Entry {
                room_id: room_id.to_string(),
                device_id,
                key,
                sent: now_ms(),
                ended: false,
            });
        })
        .await
    }

    /// The entries a leave of this device looks at, in a room or in every
    /// room: its own, and those of an earlier device whose session ended.
    async fn to_leave(&self, room_id: Option<&RoomId>) -> Result<Vec<Entry>> {
        Ok(load(self.host.as_ref(), &self.user_id)
            .await?
            .into_iter()
            .filter(|e| room_id.is_none_or(|room| e.room_id == room.as_str()))
            .filter(|e| e.device_id == self.device_id || e.ended)
            .collect())
    }

    /// Forgets an entry a leave settled, unless it changed since.
    async fn forget(&self, seen: &Entry) -> Result<()> {
        let seen = seen.clone();
        change(self.host.as_ref(), &self.user_id, move |entries| {
            entries.retain(|e| *e != seen)
        })
        .await
    }

    /// Marks this device's entries as of a session that ended here.
    pub(crate) async fn mark_ended(&self) -> Result<()> {
        mark_ended(self.host.as_ref(), &self.user_id, &self.device_id).await
    }

    /// Whether every entry of this device is marked as of a session that
    /// ended here.
    #[cfg(test)]
    pub(crate) async fn ended_here(&self) -> bool {
        let entries = load(self.host.as_ref(), &self.user_id).await.unwrap();
        let own: Vec<_> = entries
            .iter()
            .filter(|e| e.device_id == self.device_id)
            .collect();
        !own.is_empty() && own.iter().all(|e| e.ended)
    }

    #[cfg(test)]
    async fn entries(&self) -> Vec<Entry> {
        load(self.host.as_ref(), &self.user_id).await.unwrap()
    }
}

/// A membership the homeserver holds under a key: its content, and who sent
/// it when the homeserver's answer is an event by contract (the room's full
/// state), never guessed from the shape of an answer.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Held {
    pub sender: Option<String>,
    pub content: Value,
}

impl Held {
    /// From the content of the state event under a key, as the homeserver
    /// gives it when asked for that key: whatever it holds is content.
    pub(crate) fn content(content: Value) -> Self {
        Self {
            sender: None,
            content,
        }
    }

    /// From the room's full state, whose entries are events: the call
    /// membership under `key`, with its sender.
    pub(crate) fn in_state(events: &[Value], key: &str) -> Option<Self> {
        let event = events.iter().find(|event| {
            event.get("type").and_then(Value::as_str) == Some(MEMBERSHIP)
                && event.get("state_key").and_then(Value::as_str) == Some(key)
        })?;
        Some(Self {
            sender: event
                .get("sender")
                .and_then(Value::as_str)
                .map(str::to_owned),
            content: event.get("content").cloned().unwrap_or(Value::Null),
        })
    }
}

/// Whether the membership held under a key names the user and `device_id`:
/// what a leave clears. The empty membership, and one another user sent or
/// that names another device, are never cleared. Under this device's own key
/// (`own`) the content says enough; another device's key is cleared only
/// when the homeserver's event says the user sent what is there.
fn attributable(held: &Held, user_id: &str, device_id: &str, own: bool) -> bool {
    let Some(content) = held.content.as_object() else {
        return false;
    };
    let sent_by_user = match held.sender.as_deref() {
        Some(sender) => sender == user_id,
        None => own,
    };
    !content.is_empty()
        && sent_by_user
        && content.get("device_id").and_then(Value::as_str) == Some(device_id)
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
    /// The calls that started in the room and have not ended.
    reserved: std::sync::atomic::AtomicUsize,
}

/// A call's claim on its room from its start to its end: no leave starts or
/// clears there meanwhile.
pub(crate) struct Reservation(Arc<Slot>);

impl Drop for Reservation {
    fn drop(&mut self) {
        self.0.reserved.fetch_sub(1, Ordering::SeqCst);
    }
}

/// The ownership of the device's membership in one room.
pub(crate) struct Owner {
    room_id: OwnedRoomId,
    slot: Arc<Slot>,
    generation: u64,
    guard: Option<OwnedMutexGuard<()>>,
    busy: Busy,
    /// While the owner works: none while a leave only waits to look again
    /// for a write that may still land.
    working: Option<Working>,
}

impl Owner {
    pub(crate) fn room_id(&self) -> &RoomId {
        &self.room_id
    }

    /// Whether a newer owner took the room, or a call reserved it.
    fn superseded(&self) -> bool {
        self.slot.generation.load(Ordering::SeqCst) != self.generation
            || self.slot.reserved.load(Ordering::SeqCst) > 0
    }

    /// Gives up the room's lock while waiting to try again.
    fn release(&mut self) {
        self.guard.take();
    }

    /// Gives up the room's lock, and counts as nothing under way, while
    /// waiting only to look again for a write that may still land: a
    /// sign-out or a stop does not wait for that (the record keeps it for
    /// the next start or sign-in).
    fn rest(&mut self) {
        self.release();
        self.working.take();
    }

    /// Takes the room's lock again: false if a newer owner took the room
    /// meanwhile.
    async fn reacquire(&mut self) -> bool {
        if self.superseded() {
            return false;
        }
        if self.working.is_none() {
            self.working = Some(self.busy.start());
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

    /// Reserves the room for a call that starts: taken before the call waits
    /// for anything, and held until it ends.
    pub(crate) fn reserve(&self, room_id: &RoomId) -> Reservation {
        let slot = self.slot(room_id);
        slot.reserved.fetch_add(1, Ordering::SeqCst);
        Reservation(slot)
    }

    /// Whether a call holds the room.
    fn reserved(&self, room_id: &RoomId) -> bool {
        self.slot(room_id).reserved.load(Ordering::SeqCst) > 0
    }

    /// Takes the room's membership for a new owner: waits for a leave
    /// attempt under way there, and makes any leave that waits to try again
    /// give way.
    pub(crate) async fn take(&self, room_id: &RoomId) -> Owner {
        self.taking(room_id).await
    }

    /// [`Self::take`], as a future that holds nothing of `self`.
    fn taking(&self, room_id: &RoomId) -> impl Future<Output = Owner> + SendOutsideWasm + 'static {
        let busy = self.busy.clone();
        let working = busy.start();
        let slot = self.slot(room_id);
        let room_id = room_id.to_owned();
        async move {
            let guard = slot.lock.clone().lock_owned().await;
            let generation = slot.generation.fetch_add(1, Ordering::SeqCst) + 1;
            Owner {
                room_id,
                slot,
                generation,
                guard: Some(guard),
                busy,
                working: Some(working),
            }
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
    /// The membership the homeserver holds under a key, if any: with its
    /// sender when `attributed` (from the room's full state), else its
    /// content only.
    fn held(
        &self,
        room_id: &RoomId,
        key: &str,
        attributed: bool,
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
            for entry in record.to_leave(Some(owner.room_id())).await? {
                let own = entry.device_id == record.device_id;
                // Whether the write can still land after this look.
                let settles = entry.sent + WRITE_SETTLES.as_millis() as u64;
                let looked = now_ms();
                if let Some(held) = homeserver.held(owner.room_id(), &entry.key, !own).await?
                    && attributable(&held, &record.user_id, &entry.device_id, own)
                {
                    // A call that started while the membership was read
                    // keeps it.
                    if owner.superseded() {
                        return Result::Ok(Err(()));
                    }
                    homeserver.clear(owner.room_id(), &entry.key).await?;
                }
                if looked < settles {
                    // A write sent lately may still land: looked at again.
                    settling = settling.max(Some(settles - looked));
                } else {
                    // Nothing of it is there, or its clear landed, and
                    // nothing of it can land any more.
                    record.forget(&entry).await?;
                }
            }
            Result::Ok(Ok(settling))
        };
        let next = match attempt.await {
            Ok(Err(())) | Ok(Ok(None)) => return,
            Ok(Ok(Some(settling))) => {
                owner.rest();
                Duration::from_millis(settling)
            }
            Err(error) => {
                tracing::warn!(room = %owner.room_id(), %error, "could not leave a call; trying again");
                owner.release();
                let next = wait;
                let refused = error.matrix.as_ref().is_some_and(|m| m.status == 403);
                wait = (wait * 2).min(match refused {
                    true => MOST_BETWEEN_REFUSALS,
                    false => MOST_BETWEEN_ATTEMPTS,
                });
                next
            }
        };
        drop(homeserver);
        pause(next).await;
    }
}

impl Homeserver for Active {
    async fn held(&self, room_id: &RoomId, key: &str, attributed: bool) -> Result<Option<Held>> {
        // From the homeserver, not the store: what the sync stored may be
        // older than what it holds.
        if attributed {
            let request = get_state_events::v3::Request::new(room_id.to_owned());
            let state = self
                .client
                .send(request)
                .await
                .context("reading the room's state")?;
            let events: Vec<Value> = state
                .room_state
                .iter()
                .filter_map(|event| serde_json::from_str(event.json().get()).ok())
                .collect();
            return Ok(Held::in_state(&events, key));
        }
        let request = get_state_event_for_key::v3::Request::new(
            room_id.to_owned(),
            StateEventType::from(MEMBERSHIP),
            key.to_owned(),
        );
        match self.client.send(request).await {
            Ok(response) => Ok(Some(Held::content(
                serde_json::from_str::<Value>(response.event_or_content.get())
                    .context("reading a call membership")?,
            ))),
            Err(error)
                if error.client_api_error_kind()
                    == Some(&matrix_sdk::ruma::api::error::ErrorKind::NotFound) =>
            {
                Ok(None)
            }
            Err(error) => Err(error).context("reading a call membership"),
        }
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

/// Leaves each room of `entries`, each on its own: a room a call holds is
/// that call's to leave, and waiting for one room never holds up another.
fn leave_rooms<H: Homeserver>(
    homeserver: Weak<H>,
    record: Arc<Record>,
    memberships: &Memberships,
    entries: Vec<Entry>,
    pause: impl Fn(Duration) -> BoxFuture<'static, ()> + Clone + SendOutsideWasm + 'static,
) {
    let rooms: std::collections::BTreeSet<String> =
        entries.into_iter().map(|e| e.room_id).collect();
    for room_id in rooms {
        let Ok(room_id) = OwnedRoomId::try_from(room_id) else {
            continue;
        };
        if memberships.reserved(&room_id) {
            continue;
        }
        let taking = memberships.taking(&room_id);
        let (homeserver, record, pause) = (homeserver.clone(), record.clone(), pause.clone());
        spawn(async move {
            leave(homeserver, record, taking.await, pause).await;
        });
    }
}

fn pause(wait: Duration) -> BoxFuture<'static, ()> {
    Box::pin(matrix_sdk::sleep::sleep(wait))
}

impl Active {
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
    /// user on this host that ended, left behind.
    pub(crate) async fn leave_recorded(self: Arc<Self>) {
        let Ok(entries) = self.memberships.record.to_leave(None).await else {
            return;
        };
        leave_rooms(
            Arc::downgrade(&self),
            self.memberships.record.clone(),
            &self.memberships,
            entries,
            pause,
        );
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
        fn store_location(&self, slot: &str, _: crate::host::Stores<'_>) -> String {
            slot.to_owned()
        }
        async fn delete_stores(
            &self,
            _: &str,
            _: Option<crate::host::Stores<'_>>,
        ) -> std::result::Result<(), String> {
            Ok(())
        }
        async fn delete_login_stores(
            &self,
            _: &str,
            _: crate::host::Stores<'_>,
        ) -> std::result::Result<(), String> {
            Ok(())
        }
        // Each read and write lets others run, as a real host's does.
        async fn load(&self, key: &str) -> std::result::Result<Option<String>, String> {
            let value = self.0.lock().unwrap().get(key).cloned();
            tokio::task::yield_now().await;
            Ok(value)
        }
        async fn save(&self, key: &str, value: &str) -> std::result::Result<(), String> {
            tokio::task::yield_now().await;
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
        /// It fails as a homeserver that refuses.
        refuses: bool,
        reads: StdMutex<usize>,
        clears: StdMutex<Vec<String>>,
        /// Holds every clear until it is told to go on.
        gate: StdMutex<Option<Arc<tokio::sync::Semaphore>>>,
        /// Runs at every read, after it was answered.
        on_read: StdMutex<Option<Box<dyn FnMut() + Send>>>,
    }

    impl Fake {
        fn fail(&self) -> Result<()> {
            let mut failing = self.failing.lock().unwrap();
            if *failing > 0 {
                *failing -= 1;
                let mut error = dirac_protocol::BackendError::internal("offline");
                error.matrix = self.refuses.then(|| dirac_protocol::MatrixErrorInfo {
                    errcode: "M_FORBIDDEN".to_owned(),
                    status: 403,
                    retry_after_ms: None,
                });
                return Err(error);
            }
            Ok(())
        }

        /// The homeserver holds `content`, sent by `sender`, under the key.
        fn hold(&self, key: &str, sender: &str, content: Value) {
            self.held.lock().unwrap().insert(
                key.to_owned(),
                Held {
                    sender: Some(sender.to_owned()),
                    content,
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
        async fn held(&self, _: &RoomId, key: &str, attributed: bool) -> Result<Option<Held>> {
            self.fail()?;
            *self.reads.lock().unwrap() += 1;
            // Read for one key, the homeserver gives the content only.
            let held = self
                .held
                .lock()
                .unwrap()
                .get(key)
                .cloned()
                .map(|held| Held {
                    sender: if attributed { held.sender } else { None },
                    content: held.content,
                });
            if let Some(on_read) = self.on_read.lock().unwrap().as_mut() {
                on_read();
            }
            Ok(held)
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
                    sender: Some(ME.to_owned()),
                    content: json!({}),
                },
            );
            self.clears.lock().unwrap().push(key.to_owned());
            Ok(())
        }
    }

    fn key() -> String {
        own_key(ME, DEVICE, "11")
    }

    /// This device's membership, the `n`th it wrote.
    fn membership(n: u64) -> Value {
        json!({
            "application": "m.call", "call_id": "", "scope": "m.room",
            "device_id": DEVICE, "membershipID": format!("{ME}:{DEVICE}"),
            "expires": 14_400_000, "created_ts": n,
        })
    }

    fn record(host: &Arc<MemoryHost>) -> Arc<Record> {
        Arc::new(Record::new(host.clone(), ME, DEVICE))
    }

    fn memberships(host: &Arc<MemoryHost>) -> Memberships {
        Memberships::new(Record::new(host.clone(), ME, DEVICE))
    }

    fn no_pause(_: Duration) -> BoxFuture<'static, ()> {
        Box::pin(tokio::task::yield_now())
    }

    fn room() -> &'static RoomId {
        room_id!("!call:example.org")
    }

    /// Makes every write `user` recorded `ago` milliseconds old.
    async fn sent_ago(host: &Arc<MemoryHost>, user: &str, ago: u64) {
        change(host.as_ref(), user, move |entries| {
            for entry in entries.iter_mut() {
                entry.sent = now_ms() - ago;
            }
        })
        .await
        .unwrap();
    }

    /// Past the time a leave looks again after a write.
    const SETTLED: u64 = WRITE_SETTLES.as_millis() as u64 + 1_000;

    /// A record of one write under this device's key, sent long enough ago
    /// to have landed.
    async fn joined(host: &Arc<MemoryHost>) -> Arc<Record> {
        let record = record(host);
        record.writing(room(), &key()).await.unwrap();
        sent_ago(host, ME, SETTLED).await;
        record
    }

    /// Leaves the room with `record` against `fake`, with no wait between
    /// attempts.
    async fn leave_now(fake: &Arc<Fake>, host: &Arc<MemoryHost>, record: Arc<Record>) {
        let memberships = memberships(host);
        leave(
            Arc::downgrade(fake),
            record,
            memberships.take(room()).await,
            no_pause,
        )
        .await;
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
            {
                let mut unnamed = own.clone();
                unnamed.as_object_mut().unwrap().remove("membershipID");
                unnamed
            },
            with("created_ts", json!(u64::MAX / 2)),
            with("expires", json!(30 * 24 * 3_600_000_u64)),
        ] {
            assert!(!writable(&refused, ME, DEVICE, &key), "{refused}");
        }
        // Under a key of another device, its own content is not its own.
        assert!(!writable(&own, ME, DEVICE, &own_key(ME, "OTHER", "11")));
    }

    #[test]
    fn a_call_never_writes_over_another_devices_membership_under_its_key() {
        let held = |sender: Option<&str>, content: Value| Held {
            sender: sender.map(str::to_owned),
            content,
        };
        assert!(may_replace(None, ME, DEVICE));
        assert!(may_replace(Some(&held(Some(ME), json!({}))), ME, DEVICE));
        assert!(may_replace(
            Some(&held(Some(ME), membership(1))),
            ME,
            DEVICE
        ));
        assert!(may_replace(Some(&held(None, membership(1))), ME, DEVICE));
        // The device whose short key this device's key also is.
        let sibling = json!({
            "application": "m.call", "call_id": "", "scope": "m.room",
            "device_id": format!("{DEVICE}_m.call"), "expires": 14_400_000,
        });
        assert!(!may_replace(
            Some(&held(Some(ME), sibling.clone())),
            ME,
            DEVICE
        ));
        assert!(!may_replace(Some(&held(None, sibling)), ME, DEVICE));
        assert!(!may_replace(
            Some(&held(Some("@mallory:example.org"), membership(1))),
            ME,
            DEVICE
        ));
        assert!(!may_replace(
            Some(&held(Some(ME), json!("text"))),
            ME,
            DEVICE
        ));
    }

    #[tokio::test]
    async fn a_call_that_wrote_nothing_leaves_nothing() {
        let fake = Arc::new(Fake::default());
        fake.hold(&key(), ME, membership(1));
        let host = Arc::new(MemoryHost::default());
        leave_now(&fake, &host, record(&host)).await;
        assert_eq!(*fake.reads.lock().unwrap(), 0);
        assert!(fake.clears.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_leave_clears_what_names_this_user_and_device_and_nothing_else() {
        let host = Arc::new(MemoryHost::default());
        // What it wrote, under its own key: the content says enough. A
        // membership naming this device under its key, whoever sent it, is
        // never a call of anyone else's. Past the time the write could land,
        // the room is forgotten once nothing of it is left there.
        for sender in [ME, "@mallory:example.org"] {
            let record = joined(&host).await;
            let fake = Arc::new(Fake::default());
            fake.hold(&key(), sender, membership(1));
            leave_now(&fake, &host, record.clone()).await;
            assert_eq!(*fake.clears.lock().unwrap(), vec![key()]);
            assert!(record.entries().await.is_empty());
        }
        // Under its key, a membership of the device whose short key this key
        // also is, or none: never cleared, and the room is forgotten.
        let sibling = json!({
            "application": "m.call", "call_id": "", "scope": "m.room",
            "device_id": format!("{DEVICE}_m.call"), "expires": 14_400_000,
        });
        for content in [sibling, json!({})] {
            let record = joined(&host).await;
            let fake = Arc::new(Fake::default());
            fake.hold(&key(), ME, content.clone());
            leave_now(&fake, &host, record.clone()).await;
            assert!(fake.clears.lock().unwrap().is_empty(), "{content}");
            assert!(record.entries().await.is_empty(), "{content}");
        }
    }

    /// A write may land after a leave looked: an empty look before it could
    /// last land keeps the room, the look after it clears what landed, and
    /// only a look past that time forgets the room.
    #[tokio::test]
    async fn a_room_is_forgotten_only_by_a_look_past_the_last_landing() {
        let host = Arc::new(MemoryHost::default());
        let record = record(&host);
        record.writing(room(), &key()).await.unwrap();
        let fake = Arc::new(Fake::default());
        let waits = Arc::new(StdMutex::new(Vec::new()));
        let (late, waited, kept) = (fake.clone(), waits.clone(), host.clone());
        let pause = move |wait: Duration| -> BoxFuture<'static, ()> {
            let (late, waited, kept) = (late.clone(), waited.clone(), kept.clone());
            Box::pin(async move {
                waited.lock().unwrap().push(wait);
                // The write lands after the first, empty, look; then the
                // time it could last land passes.
                late.hold(&key(), ME, membership(1));
                sent_ago(&kept, ME, SETTLED).await;
            })
        };
        let memberships = memberships(&host);
        leave(
            Arc::downgrade(&fake),
            record.clone(),
            memberships.take(room()).await,
            pause,
        )
        .await;
        let waits = waits.lock().unwrap().clone();
        assert_eq!(waits.len(), 1, "the empty look kept the room");
        assert!(waits[0] <= WRITE_SETTLES && waits[0] > WRITE_SETTLES / 2);
        assert_eq!(
            *fake.clears.lock().unwrap(),
            vec![key()],
            "what landed is cleared"
        );
        assert!(!fake.holds(&key()));
        assert!(record.entries().await.is_empty(), "then forgotten");

        // An empty look past that time forgets the room at once.
        record.writing(room(), &key()).await.unwrap();
        sent_ago(&host, ME, SETTLED).await;
        let fake = Arc::new(Fake::default());
        leave_now(&fake, &host, record.clone()).await;
        assert!(fake.clears.lock().unwrap().is_empty());
        assert!(record.entries().await.is_empty());
    }

    #[tokio::test]
    async fn an_earlier_device_is_cleared_only_once_its_session_ended_here() {
        let host = Arc::new(MemoryHost::default());
        // An earlier device of the user wrote, and is still signed in.
        let earlier = joined(&host).await;
        let later = Arc::new(Record::new(host.clone(), ME, "LATERDEVICE"));
        let fake = Arc::new(Fake::default());
        fake.hold(&key(), ME, membership(1));
        leave_now(&fake, &host, later.clone()).await;
        assert!(
            fake.clears.lock().unwrap().is_empty(),
            "its own leave is its own"
        );
        assert_eq!(*fake.reads.lock().unwrap(), 0);
        // Its sign-out here marks what it left: the later device clears it
        // when the room's state says the user sent what is there, and it
        // still names that device.
        earlier.mark_ended().await.unwrap();
        fake.hold(&key(), "@mallory:example.org", membership(1));
        leave_now(&fake, &host, later.clone()).await;
        assert!(fake.clears.lock().unwrap().is_empty(), "not the user's");
        joined(&host).await.mark_ended().await.unwrap();
        fake.hold(&key(), ME, membership(1));
        leave_now(&fake, &host, later.clone()).await;
        assert_eq!(*fake.clears.lock().unwrap(), vec![key()]);
        // Another user's record is not this one.
        let bob = Record::new(host.clone(), "@bob:example.org", DEVICE);
        joined(&host).await;
        assert!(bob.entries().await.is_empty());
    }

    /// What a homeserver answers for one key is content, whatever it holds:
    /// fields that look like an event's never name a sender. Only an event
    /// of the room's full state does.
    #[test]
    fn a_sender_comes_only_from_an_event_of_the_rooms_state() {
        let posing = json!({
            "event_id": "$posing", "sender": ME, "type": MEMBERSHIP,
            "content": membership(1),
        });
        let held = Held::content(posing.clone());
        assert_eq!(held.sender, None);
        assert_eq!(held.content, posing);
        assert!(!attributable(&held, ME, DEVICE, false));

        let event = |kind: &str, key: &str, sender: &str| json!({ "type": kind, "state_key": key, "sender": sender, "content": membership(1) });
        let state = [
            event("m.room.member", &key(), "@mallory:example.org"),
            event(MEMBERSHIP, "other", "@mallory:example.org"),
            event(MEMBERSHIP, &key(), ME),
        ];
        let held = Held::in_state(&state, &key()).unwrap();
        assert_eq!(held.sender.as_deref(), Some(ME));
        assert!(attributable(&held, ME, DEVICE, false));
        let by_mallory = [event(MEMBERSHIP, &key(), "@mallory:example.org")];
        let held = Held::in_state(&by_mallory, &key()).unwrap();
        assert!(!attributable(&held, ME, DEVICE, false));
        assert_eq!(Held::in_state(&state[..2], &key()), None);
    }

    /// A record that cannot be read is never taken for an empty one, and
    /// never written over.
    #[tokio::test]
    async fn a_record_that_cannot_be_read_is_never_written_over() {
        let host = Arc::new(MemoryHost::default());
        host.save(&record_key(ME), "[{\"room_id\": ").await.unwrap();
        let record = record(&host);
        assert!(record.writing(room(), &key()).await.is_err());
        assert!(record.mark_ended().await.is_err());
        assert!(record.to_leave(None).await.is_err());
        assert_eq!(
            host.load(&record_key(ME)).await.unwrap().as_deref(),
            Some("[{\"room_id\": ")
        );
    }

    /// Records kept under the names development builds used are another
    /// account's business, or no one's: left byte for byte, and nothing of
    /// them ever reaches this user's record.
    #[tokio::test]
    async fn records_under_earlier_names_are_left_as_they_are() {
        let host = Arc::new(MemoryHost::default());
        let hex = |text: &str| text.bytes().map(|b| format!("{b:02x}")).collect::<String>();
        let foreign = r#"[{"room_id":"!other:example.org","device_id":"OTHER","key":"_@carol:example.org_OTHER_m.call","sent":1,"ended":true}]"#;
        let earlier = [
            format!("call-memberships/{ME}"),
            format!("call-memberships/{}-{}", hex(ME), hex(DEVICE)),
        ];
        for name in &earlier {
            host.save(name, foreign).await.unwrap();
        }
        let record = joined(&host).await;
        record.mark_ended().await.unwrap();
        let fake = Arc::new(Fake::default());
        fake.hold(&key(), ME, membership(1));
        leave_now(&fake, &host, record.clone()).await;
        for name in &earlier {
            assert_eq!(
                host.load(name).await.unwrap().as_deref(),
                Some(foreign),
                "{name}"
            );
        }
        assert!(
            Record::new(host.clone(), ME, "OTHER")
                .entries()
                .await
                .iter()
                .all(|entry| entry.device_id != "OTHER")
        );
    }

    /// On the native host: one record per user, whose name has the same
    /// length however long the user ID is.
    #[tokio::test]
    async fn the_native_host_keeps_one_record_per_user_named_by_a_fixed_length_hash() {
        let dir =
            std::env::temp_dir().join(format!("dirac-call-record-{}", crate::util::random_id()));
        let host: Arc<dyn Host> = Arc::new(crate::host::native::DirHost::new(&dir, "test"));
        let long = format!("@{}:example.org", "a".repeat(255 - 13));
        assert_eq!(long.len(), 255);
        let users = [
            long.as_str(),
            "@first.last:example.org",
            "@first_last:example.org",
            "@first-last:example.org",
        ];
        for (n, user) in users.iter().enumerate() {
            let device = format!("D{n}");
            Record::new(host.clone(), user, &device)
                .writing(room(), &own_key(user, &device, "11"))
                .await
                .unwrap();
            assert_eq!(record_key(user).len(), "call-memberships/".len() + 64);
        }
        for (n, user) in users.iter().enumerate() {
            let entries = Record::new(host.clone(), user, "ANY").entries().await;
            assert_eq!(entries.len(), 1, "{user}");
            assert_eq!(entries[0].device_id, format!("D{n}"));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Two backends over one storage (two tabs, each with its own worker):
    /// every change is one step of the host's, so neither loses the other's.
    #[tokio::test]
    async fn two_sessions_of_one_user_never_lose_each_others_changes() {
        let host = Arc::new(MemoryHost::default());
        let first = record(&host);
        let second = Arc::new(Record::new(host.clone(), ME, "SECONDDEVICE"));
        for n in 0..20 {
            let room = OwnedRoomId::try_from(format!("!room{n}:example.org")).unwrap();
            let (a, b) = (first.clone(), second.clone());
            let (room_a, room_b) = (room.clone(), room.clone());
            let (one, two) = tokio::join!(
                tokio::spawn(async move { a.writing(&room_a, &key()).await }),
                tokio::spawn(async move {
                    b.writing(&room_b, &own_key(ME, "SECONDDEVICE", "11")).await
                }),
            );
            one.unwrap().unwrap();
            two.unwrap().unwrap();
        }
        let entries = first.entries().await;
        assert_eq!(entries.len(), 40);
    }

    #[tokio::test]
    async fn a_room_a_call_holds_never_holds_up_the_leave_of_another() {
        let host = Arc::new(MemoryHost::default());
        let record = record(&host);
        let held = room_id!("!held:example.org");
        let other = room_id!("!other:example.org");
        record.writing(held, &key()).await.unwrap();
        record.writing(other, &key()).await.unwrap();
        sent_ago(&host, ME, SETTLED).await;
        let fake = Arc::new(Fake::default());
        fake.hold(&key(), ME, membership(1));
        let memberships = memberships(&host);
        // A call runs in the first room, for the whole pass.
        let _reservation = memberships.reserve(held);
        let _owner = memberships.take(held).await;
        leave_rooms(
            Arc::downgrade(&fake),
            record.clone(),
            &memberships,
            record.entries().await,
            no_pause,
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            while fake.clears.lock().unwrap().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the other room is left");
        assert_eq!(*fake.reads.lock().unwrap(), 1, "the held room is not read");
    }

    #[tokio::test]
    async fn a_reserved_room_is_never_cleared() {
        let host = Arc::new(MemoryHost::default());
        // A call that started in the room before the leave.
        let record = joined(&host).await;
        let fake = Arc::new(Fake::default());
        fake.hold(&key(), ME, membership(1));
        let memberships = memberships(&host);
        let reservation = memberships.reserve(room());
        let owner = memberships.take(room()).await;
        leave(Arc::downgrade(&fake), record.clone(), owner, no_pause).await;
        assert_eq!(*fake.reads.lock().unwrap(), 0);
        drop(reservation);
        // A call that starts while the leave reads what is held.
        let memberships = Arc::new(memberships);
        let starting = memberships.clone();
        let started = Arc::new(StdMutex::new(None));
        let kept = started.clone();
        *fake.on_read.lock().unwrap() = Some(Box::new(move || {
            kept.lock().unwrap().replace(starting.reserve(room()));
        }));
        leave(
            Arc::downgrade(&fake),
            record.clone(),
            memberships.take(room()).await,
            no_pause,
        )
        .await;
        assert_eq!(*fake.reads.lock().unwrap(), 1);
        assert!(
            fake.clears.lock().unwrap().is_empty(),
            "the starting call keeps it"
        );
        assert!(fake.holds(&key()));
        assert_eq!(
            record.entries().await.len(),
            1,
            "and the room stays recorded"
        );
    }

    #[tokio::test]
    async fn a_leave_the_homeserver_did_not_take_is_tried_again() {
        let host = Arc::new(MemoryHost::default());
        let record = joined(&host).await;
        let fake = Arc::new(Fake::default());
        fake.hold(&key(), ME, membership(1));
        *fake.failing.lock().unwrap() = 3;
        let memberships = memberships(&host);
        leave(
            Arc::downgrade(&fake),
            record.clone(),
            memberships.take(room()).await,
            no_pause,
        )
        .await;
        assert!(!fake.holds(&key()));
    }

    /// A homeserver out of reach is tried every minute, one that refuses less
    /// and less often.
    #[tokio::test]
    async fn a_leave_the_homeserver_refuses_is_tried_now_and_then() {
        for (refuses, longest) in [(false, 60), (true, 60 * 60)] {
            let host = Arc::new(MemoryHost::default());
            let record = joined(&host).await;
            let fake = Arc::new(Fake {
                refuses,
                ..Fake::default()
            });
            fake.hold(&key(), ME, membership(1));
            *fake.failing.lock().unwrap() = 20;
            let waited = Arc::new(StdMutex::new(Vec::new()));
            let waits = waited.clone();
            leave(
                Arc::downgrade(&fake),
                record,
                memberships(&host).take(room()).await,
                move |wait| {
                    waits.lock().unwrap().push(wait);
                    no_pause(wait)
                },
            )
            .await;
            assert!(!fake.holds(&key()));
            let last = waited.lock().unwrap()[19];
            assert_eq!(last, Duration::from_secs(longest), "refuses: {refuses}");
        }
    }

    #[tokio::test]
    async fn a_clear_under_way_ends_before_the_next_call_in_the_room_starts() {
        let host = Arc::new(MemoryHost::default());
        let record = joined(&host).await;
        let fake = Arc::new(Fake::default());
        fake.hold(&key(), ME, membership(1));
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        *fake.gate.lock().unwrap() = Some(gate.clone());
        let memberships = Arc::new(memberships(&host));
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
        fake.hold(&key(), ME, membership(1));
        *fake.failing.lock().unwrap() = 1;
        let memberships = Arc::new(memberships(&host));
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
            record.entries().await.len(),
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
            DEVICE,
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
    async fn a_leave_waiting_only_for_a_late_write_is_not_under_way() {
        let host = Arc::new(MemoryHost::default());
        let record = record(&host);
        // Sent just now: once cleared, the room is looked at again later.
        record.writing(room(), &key()).await.unwrap();
        let fake = Arc::new(Fake::default());
        fake.hold(&key(), ME, membership(1));
        *fake.failing.lock().unwrap() = 1;
        let memberships = Arc::new(memberships(&host));
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let (waiting, saw, kept) = (memberships.clone(), seen.clone(), host.clone());
        let pause = move |_: Duration| -> BoxFuture<'static, ()> {
            let (waiting, saw, kept) = (waiting.clone(), saw.clone(), kept.clone());
            Box::pin(async move {
                let settled = waiting.settled(Duration::from_millis(20)).await;
                let looks = {
                    let mut saw = saw.lock().unwrap();
                    saw.push(settled);
                    saw.len()
                };
                // Then the time the write could last land passes.
                if looks == 2 {
                    sent_ago(&kept, ME, SETTLED).await;
                }
            })
        };
        leave(
            Arc::downgrade(&fake),
            record.clone(),
            memberships.take(room()).await,
            pause,
        )
        .await;
        // Waiting to try again after a failure, the leave is under way; once
        // cleared and waiting only for the write, it is not.
        assert_eq!(*seen.lock().unwrap(), vec![false, true]);
        assert_eq!(*fake.clears.lock().unwrap(), vec![key()]);
        assert!(record.entries().await.is_empty());
        assert!(memberships.settled(Duration::from_millis(20)).await);
    }

    #[tokio::test]
    async fn waiting_for_calls_and_leaves_to_end_is_bounded() {
        let memberships =
            Memberships::new(Record::new(Arc::new(MemoryHost::default()), ME, DEVICE));
        assert!(memberships.settled(Duration::from_millis(10)).await);
        let owner = memberships.take(room()).await;
        assert!(!memberships.settled(Duration::from_millis(50)).await);
        drop(owner);
        assert!(memberships.settled(Duration::from_millis(50)).await);
    }
}
