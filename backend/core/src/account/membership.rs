//! The call memberships of this device, and leaving them when a call ends
//! without its widget having left.
//!
//! What is left is never what a widget asked for: it is this device's own
//! membership keys in the room, built here from the account's user and
//! device, and only when the homeserver still holds one of them. So a widget
//! request that the driver refused, or one that never reached the
//! homeserver, makes no difference to what a leave removes, and a join whose
//! answer was lost is still left.
//!
//! A room's membership has one owner at a time: the call that runs in it, or
//! the leave of the call that ended there. A call waits for a leave attempt
//! under way before it starts, and a leave that has to wait to try again
//! gives way to a newer call in the room, whose own end leaves whatever is
//! left. The rooms where this device may still be in a call are recorded in
//! the store until a leave confirmed them empty, so that a leave the
//! homeserver never got (the network was down, the last tab closed, the app
//! was quit) is made at the next start.

use std::{
    collections::{BTreeSet, HashMap},
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use matrix_sdk::{
    BoxFuture, Client, SendOutsideWasm, SyncOutsideWasm,
    executor::spawn,
    ruma::{
        OwnedRoomId, RoomId,
        api::client::state::{get_state_event_for_key, send_state_event},
        events::{AnyStateEventContent, StateEventType},
        serde::Raw,
    },
};
use serde_json::{Value, value::to_raw_value};
use tokio::sync::{OwnedMutexGuard, watch};

use super::Active;
use crate::error::{Context, Result};

/// The event type of the call memberships a call writes.
pub(crate) const MEMBERSHIP: &str = "org.matrix.msc3401.call.member";

/// Where the rooms that may still hold this device's membership are kept.
const RECORD: &[u8] = b"chat.dirac.call_memberships";

/// How long one leave attempt may take.
const ATTEMPT_PATIENCE: Duration = Duration::from_secs(15);
/// The longest wait between two leave attempts.
const MOST_BETWEEN_ATTEMPTS: Duration = Duration::from_secs(60);

/// The state keys of this device's own call memberships, in every form a
/// call writes them. The bare user ID of legacy calls is not one: it can
/// stand for several devices of the account.
pub(crate) fn own_keys(user_id: &str, device_id: &str) -> [String; 4] {
    [
        format!("_{user_id}_{device_id}_m.call"),
        format!("{user_id}_{device_id}_m.call"),
        format!("_{user_id}_{device_id}"),
        format!("{user_id}_{device_id}"),
    ]
}

/// Who owns this device's membership in each room.
#[derive(Default)]
pub(crate) struct Memberships {
    rooms: Mutex<HashMap<OwnedRoomId, Arc<Slot>>>,
    /// The calls running and the leaves under way, for whoever has to wait
    /// for them to end.
    busy: Busy,
    /// Serializes changes to the stored record.
    record: tokio::sync::Mutex<()>,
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

/// What a leave needs of the account.
pub(crate) trait Homeserver: SendOutsideWasm + SyncOutsideWasm + 'static {
    /// Which of the keys the homeserver holds a membership under.
    fn held(
        &self,
        room_id: &RoomId,
        keys: &[String],
    ) -> impl Future<Output = Result<Vec<String>>> + SendOutsideWasm;
    /// Writes the empty membership under a key.
    fn clear(
        &self,
        room_id: &RoomId,
        key: &str,
    ) -> impl Future<Output = Result<()>> + SendOutsideWasm;
    /// Adds a room to the record, or takes one out.
    fn record(
        &self,
        room_id: &RoomId,
        held: bool,
    ) -> impl Future<Output = Result<()>> + SendOutsideWasm;
}

/// Leaves the room unless a newer owner took it, trying again while the
/// homeserver cannot be reached and the account is there. The room is taken
/// out of the record once it holds no membership of this device.
pub(crate) async fn leave<H: Homeserver>(
    homeserver: Weak<H>,
    keys: [String; 4],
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
        let attempt = async {
            for key in homeserver.held(owner.room_id(), &keys).await? {
                homeserver.clear(owner.room_id(), &key).await?;
            }
            homeserver.record(owner.room_id(), false).await
        };
        match matrix_sdk::timeout::timeout(attempt, ATTEMPT_PATIENCE).await {
            Ok(Ok(())) => return,
            Ok(Err(error)) => {
                tracing::warn!(room = %owner.room_id(), %error, "could not leave a call; trying again");
            }
            Err(_) => {
                tracing::warn!(room = %owner.room_id(), "leaving a call took too long; trying again");
            }
        }
        drop(homeserver);
        owner.release();
        pause(wait).await;
        wait = (wait * 2).min(MOST_BETWEEN_ATTEMPTS);
    }
}

impl Homeserver for Active {
    async fn held(&self, room_id: &RoomId, keys: &[String]) -> Result<Vec<String>> {
        let mut held = Vec::new();
        for key in keys {
            let request = get_state_event_for_key::v3::Request::new(
                room_id.to_owned(),
                StateEventType::from(MEMBERSHIP),
                key.clone(),
            );
            match self.client.send(request).await {
                Ok(response) => {
                    let content: Value = serde_json::from_str(response.event_or_content.get())
                        .context("reading a call membership")?;
                    if content.as_object().is_some_and(|c| !c.is_empty()) {
                        held.push(key.clone());
                    }
                }
                Err(error)
                    if error.client_api_error_kind()
                        == Some(&matrix_sdk::ruma::api::error::ErrorKind::NotFound) => {}
                Err(error) => return Err(error).context("reading a call membership"),
            }
        }
        Ok(held)
    }

    async fn clear(&self, room_id: &RoomId, key: &str) -> Result<()> {
        let empty: Raw<AnyStateEventContent> =
            Raw::from_json(to_raw_value(&serde_json::json!({})).context("an empty membership")?);
        let request = send_state_event::v3::Request::new_raw(
            room_id.to_owned(),
            StateEventType::from(MEMBERSHIP),
            key.to_owned(),
            empty,
        );
        self.client.send(request).await.context("leaving a call")?;
        Ok(())
    }

    async fn record(&self, room_id: &RoomId, held: bool) -> Result<()> {
        record(&self.client, &self.memberships, room_id, held).await
    }
}

/// Adds a room to the stored record, or takes it out.
async fn record(
    client: &Client,
    memberships: &Memberships,
    room_id: &RoomId,
    held: bool,
) -> Result<()> {
    let _turn = memberships.record.lock().await;
    let store = client.state_store();
    let mut rooms = recorded(client).await?;
    let changed = if held {
        rooms.insert(room_id.to_string())
    } else {
        rooms.remove(room_id.as_str())
    };
    if !changed {
        return Ok(());
    }
    if rooms.is_empty() {
        store
            .remove_custom_value(RECORD)
            .await
            .context("forgetting the call memberships")?;
    } else {
        let value = serde_json::to_vec(&rooms).context("writing the call memberships")?;
        store
            .set_custom_value(RECORD, value)
            .await
            .context("recording the call memberships")?;
    }
    Ok(())
}

async fn recorded(client: &Client) -> Result<BTreeSet<String>> {
    let value = client
        .state_store()
        .get_custom_value(RECORD)
        .await
        .context("reading the call memberships")?;
    Ok(value
        .and_then(|value| serde_json::from_slice(&value).ok())
        .unwrap_or_default())
}

fn pause(wait: Duration) -> BoxFuture<'static, ()> {
    Box::pin(matrix_sdk::sleep::sleep(wait))
}

impl Active {
    fn own_keys(&self) -> Option<[String; 4]> {
        let device_id = self.client.device_id()?;
        Some(own_keys(self.user_id.as_str(), device_id.as_str()))
    }

    /// Records, before a call writes anything, that this device may hold a
    /// membership in the room.
    pub(crate) async fn record_membership(&self, room_id: &RoomId) -> Result<()> {
        record(&self.client, &self.memberships, room_id, true).await
    }

    /// Leaves the room in the background, for a call that ended there. The
    /// leave goes on while the account is there.
    pub(crate) fn leave_in_background(self: &Arc<Self>, owner: Owner) {
        let Some(keys) = self.own_keys() else {
            return;
        };
        spawn(leave(Arc::downgrade(self), keys, owner, pause));
    }

    /// Leaves the calls an earlier run of the app may have left behind.
    pub(crate) async fn leave_recorded(self: Arc<Self>) {
        let Ok(rooms) = recorded(&self.client).await else {
            return;
        };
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
    /// stops.
    pub(crate) async fn end_calls(&self, patience: Duration) {
        self.calls.end();
        if !self.memberships.settled(patience).await {
            tracing::warn!("a call was not left in time; the next start leaves it");
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex as StdMutex;

    use matrix_sdk::ruma::room_id;

    use super::*;

    /// A homeserver that holds memberships, and fails `failing` requests
    /// before it answers again.
    #[derive(Default)]
    struct Fake {
        held: StdMutex<BTreeSet<String>>,
        recorded: StdMutex<bool>,
        failing: StdMutex<usize>,
        clears: StdMutex<Vec<String>>,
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
    }

    impl Homeserver for Fake {
        async fn held(&self, _: &RoomId, keys: &[String]) -> Result<Vec<String>> {
            self.fail()?;
            let held = self.held.lock().unwrap();
            Ok(keys.iter().filter(|k| held.contains(*k)).cloned().collect())
        }

        async fn clear(&self, _: &RoomId, key: &str) -> Result<()> {
            self.fail()?;
            self.held.lock().unwrap().remove(key);
            self.clears.lock().unwrap().push(key.to_owned());
            Ok(())
        }

        async fn record(&self, _: &RoomId, held: bool) -> Result<()> {
            *self.recorded.lock().unwrap() = held;
            Ok(())
        }
    }

    fn keys() -> [String; 4] {
        own_keys("@alice:example.org", "ALICEDEVICE")
    }

    fn no_pause(_: Duration) -> BoxFuture<'static, ()> {
        Box::pin(tokio::task::yield_now())
    }

    #[test]
    fn only_device_keys_are_own_keys() {
        let keys = keys();
        assert!(keys.iter().all(|key| key.contains("ALICEDEVICE")));
        assert!(!keys.contains(&"@alice:example.org".to_owned()));
    }

    #[tokio::test]
    async fn a_leave_removes_only_what_the_homeserver_holds_of_this_device() {
        let fake = Arc::new(Fake::default());
        let own = keys()[0].clone();
        fake.held.lock().unwrap().extend([
            own.clone(),
            "_@alice:example.org_OTHERDEVICE_m.call".to_owned(),
            "@alice:example.org".to_owned(),
        ]);
        *fake.recorded.lock().unwrap() = true;
        let memberships = Memberships::default();
        let owner = memberships.take(room_id!("!call:example.org")).await;
        leave(Arc::downgrade(&fake), keys(), owner, no_pause).await;
        assert_eq!(*fake.clears.lock().unwrap(), vec![own]);
        assert!(!*fake.recorded.lock().unwrap());
        assert_eq!(fake.held.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn a_leave_the_homeserver_did_not_take_is_tried_again() {
        let fake = Arc::new(Fake::default());
        fake.held.lock().unwrap().insert(keys()[0].clone());
        *fake.recorded.lock().unwrap() = true;
        *fake.failing.lock().unwrap() = 3;
        let memberships = Memberships::default();
        let owner = memberships.take(room_id!("!call:example.org")).await;
        leave(Arc::downgrade(&fake), keys(), owner, no_pause).await;
        assert!(fake.held.lock().unwrap().is_empty());
        assert!(!*fake.recorded.lock().unwrap());
    }

    #[tokio::test]
    async fn a_leave_waiting_to_try_again_gives_way_to_a_newer_call() {
        let fake = Arc::new(Fake::default());
        fake.held.lock().unwrap().insert(keys()[0].clone());
        *fake.recorded.lock().unwrap() = true;
        *fake.failing.lock().unwrap() = 1;
        let memberships = Arc::new(Memberships::default());
        let room = room_id!("!call:example.org");
        let owner = memberships.take(room).await;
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
        leave(Arc::downgrade(&fake), keys(), owner, pause).await;
        resume.recv().await.unwrap();
        assert!(
            fake.clears.lock().unwrap().is_empty(),
            "the newer call's membership stays"
        );
        assert!(
            *fake.recorded.lock().unwrap(),
            "and its room stays recorded"
        );
        assert!(newer.lock().await.is_some());
    }

    #[tokio::test]
    async fn a_call_waits_for_the_leave_under_way_in_its_room() {
        let memberships = Arc::new(Memberships::default());
        let room = room_id!("!call:example.org");
        let leaving = memberships.take(room).await;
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
        let memberships = Memberships::default();
        assert!(memberships.settled(Duration::from_millis(10)).await);
        let owner = memberships.take(room_id!("!call:example.org")).await;
        assert!(!memberships.settled(Duration::from_millis(50)).await);
        drop(owner);
        assert!(memberships.settled(Duration::from_millis(50)).await);
    }
}
