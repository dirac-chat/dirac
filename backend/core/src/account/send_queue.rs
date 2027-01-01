//! The account's send queue: what it sends waits in the account's stores
//! until the homeserver has it, across restarts.
//!
//! The SDK keeps the queue; this keeps it moving. At the start of a run the
//! queue is held while requests older than [`STALE_AFTER`] are dropped, and
//! until the run's first sync has been applied, so that what was queued in an
//! earlier run is sent with the rooms' current state (whether a room is
//! encrypted above all); then it is released, which also starts the rooms
//! nobody opens. A failure the SDK calls recoverable (no connection, a
//! homeserver that is down) stops a room's queue, and nothing in the SDK
//! starts it again: [`keep_going`] does, after a pause that grows while the
//! room keeps failing, and once sync has had a response if it had lost the
//! homeserver, or after [`SYNC_WAIT`] without one. A retry the user asks for
//! starts it at once. When a session ends and the account stays, what was
//! queued is deleted, so that it never goes out in a later session.
//!
//! What each message shows of its sending is one explicit state
//! ([`shown_state`]), made from what the SDK's timeline says of the message
//! and what its room's queue is doing ([`Waits`]). Only an error that ends
//! the tries, or that needs the user, reads as failed: whichever of the two
//! sources is ahead of the other, a message Dirac goes on with never does.
//!
//! A message that failed for good holds back what was queued after it, and
//! says so where it is. A reaction, a deletion or a vote has no such place:
//! refused for good, it is taken out of the queue ([`drop_refused`]), the user
//! is told, and the queue goes on.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use futures_util::{StreamExt, stream::FuturesUnordered};
use matrix_sdk::{
    Client, EncryptionHold, QueueWedgeError, Room,
    ruma::{
        EventId, MilliSecondsSinceUnixEpoch, OwnedEventId, OwnedRoomId, OwnedTransactionId, RoomId,
        TransactionId, api::error::ErrorKind, time::Instant,
    },
    send_queue::{GIVEN_UP, LocalEcho, LocalEchoContent, RoomSendQueueError, RoomSendQueueUpdate},
    sleep::sleep,
    store::{DependentQueuedRequestKind, QueuedRequestKind},
};
use matrix_sdk_ui::{sync_service::State, timeline::EventSendState};
use serde_json::Value;
use tokio::sync::{broadcast::error::RecvError, watch};

use dirac_protocol::{
    BackendError, ErrorCode,
    session::{DroppedSend, DroppedSendKind},
    timeline::{Progress, SendFailure, SendState, SendWaitReason},
};

use super::{
    Active,
    stall::Reach,
    timeline::{EditTarget, edits_known_here},
};
use crate::{error::Result, util::raw_value};

/// What may start the queue, and what may add to it.
#[derive(Default)]
pub(crate) struct Gate {
    /// Set once the run's first sync has been applied.
    released: AtomicBool,
    /// Set when the session ends: nothing is queued or started anymore.
    closed: AtomicBool,
    /// Set while sync has lost the homeserver, until a sync response is in
    /// again (see [`follow_sync`]).
    behind: AtomicBool,
    /// Held for reading while something is being queued, so that a purge
    /// waits for it and then finds it.
    queueing: tokio::sync::RwLock<()>,
    /// Wakes whoever waits for the queue to be released.
    changed: tokio::sync::Notify,
    /// What the queue of each room with a message that did not go out does.
    pub(crate) waits: Waits,
}

/// How long a stopped queue, or a file uploaded straight away, waits for
/// sync to answer after it lost the homeserver: one long poll of sliding
/// sync (its `poll_timeout`), within which a homeserver that can be reached
/// answers even when nothing happened. After that, the send itself is the
/// test of whether the homeserver can be reached, and the SDK asks it
/// whether the room is encrypted before anything goes in plaintext.
pub(super) const SYNC_WAIT: Duration = Duration::from_secs(30);

/// What a room's queue does about what did not go out, for showing it. The
/// default is a queue with nothing wrong.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct RoomQueue {
    /// A failure the queue tries again by itself stopped it, and nothing has
    /// gone out since.
    stopped: Option<Stopped>,
    /// The messages that failed for good: each holds back what was queued
    /// after it.
    held_by: Vec<Held>,
    /// Where something was taken over from a replaced login (`unsent`), the
    /// messages that had failed when the account started, in the order they
    /// go: of those taken over, the first says that it failed, and the others
    /// wait for it.
    order: Vec<OwnedTransactionId>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Held {
    message: OwnedTransactionId,
    /// When it was queued, in milliseconds since the epoch; 0 for one that
    /// goes before what was queued earlier, or when it is not known.
    since: u64,
    /// Why it failed, once this run saw it fail: the queue's store does not
    /// keep what the homeserver answered.
    reason: Option<SendFailure>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Stopped {
    cause: Cause,
    next: Next,
}

/// Why a queue stopped.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Cause {
    /// The message whose sending failed; `None` when it is not known, or was
    /// canceled since.
    message: Option<OwnedTransactionId>,
    reason: SendWaitReason,
    /// What the user has to do something about, though it is tried again.
    failure: Option<SendFailure>,
}

impl Cause {
    fn of(message: OwnedTransactionId, error: &matrix_sdk::Error) -> Self {
        Self {
            message: Some(message),
            reason: wait_reason(error),
            failure: failure(error, true),
        }
    }
}

/// When a stopped queue goes on.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Next {
    /// It is trying now.
    Now,
    /// At `until` at the latest, in milliseconds since the epoch.
    By { until: u64, for_homeserver: bool },
}

impl Next {
    fn after(wait: Duration, for_homeserver: bool) -> Self {
        let now = u64::from(MilliSecondsSinceUnixEpoch::now().0);
        Self::By {
            until: now.saturating_add(wait.as_millis() as u64),
            for_homeserver,
        }
    }
}

/// What the queue of each room does about what did not go out, and which
/// wait of a stopped room is its current one: a retry the user asks for, or
/// a later stop, replaces an earlier wait, which then neither shows nor
/// starts anything.
pub(crate) struct Waits {
    shown: watch::Sender<HashMap<OwnedRoomId, RoomQueue>>,
    current: std::sync::Mutex<(u64, HashMap<OwnedRoomId, u64>)>,
}

impl Default for Waits {
    fn default() -> Self {
        Self {
            shown: watch::channel(HashMap::new()).0,
            current: Default::default(),
        }
    }
}

impl Waits {
    /// Changes what a room shows. Tells who follows only of a real change.
    fn change(&self, room_id: &RoomId, change: impl FnOnce(&mut RoomQueue)) {
        self.shown.send_if_modified(|rooms| {
            let before = rooms.get(room_id).cloned().unwrap_or_default();
            let mut now = before.clone();
            change(&mut now);
            if now == before {
                return false;
            }
            if now == RoomQueue::default() {
                rooms.remove(room_id);
            } else {
                rooms.insert(room_id.to_owned(), now);
            }
            true
        });
    }

    /// Starts a wait of `pause` for the room, replacing any earlier one.
    /// `stopped`: whether its queue does nothing meanwhile, which is shown;
    /// `cause`: what stopped it, unless the notice of it was missed.
    fn start(&self, room_id: &RoomId, stopped: bool, cause: Option<Cause>, pause: Duration) -> u64 {
        let mut current = self.current.lock().unwrap();
        current.0 += 1;
        let ticket = current.0;
        current.1.insert(room_id.to_owned(), ticket);
        if !stopped {
            return ticket;
        }
        self.change(room_id, |queue| {
            let known = queue.stopped.take().map(|stopped| stopped.cause);
            queue.stopped = Some(Stopped {
                cause: cause.or(known).unwrap_or(Cause {
                    message: None,
                    reason: SendWaitReason::Unknown,
                    failure: None,
                }),
                next: Next::after(pause, false),
            });
        });
        ticket
    }

    /// The room's wait goes on for the homeserver, for `limit` at most, while
    /// the wait is still its current one. Says whether it was.
    fn for_homeserver(&self, room_id: &RoomId, ticket: u64, limit: Duration) -> bool {
        let current = self.current.lock().unwrap();
        if current.1.get(room_id) != Some(&ticket) {
            return false;
        }
        self.change(room_id, |queue| {
            if let Some(stopped) = &mut queue.stopped {
                stopped.next = Next::after(limit, true);
            }
        });
        true
    }

    /// Ends the room's wait, or any wait it has without `ticket`: its queue
    /// tries again now. Says whether the wait ended was the current one.
    fn end(&self, room_id: &RoomId, ticket: Option<u64>) -> bool {
        let mut current = self.current.lock().unwrap();
        let ended = match (current.1.get(room_id), ticket) {
            (Some(present), Some(ticket)) => *present == ticket,
            (Some(_), None) => true,
            (None, _) => false,
        };
        if ended {
            current.1.remove(room_id);
            self.change(room_id, |queue| {
                match &mut queue.stopped {
                    // What stopped it was canceled, or never known: what
                    // goes now had no attempt that failed.
                    Some(stopped) if stopped.cause.message.is_none() => queue.stopped = None,
                    Some(stopped) => stopped.next = Next::Now,
                    None => {}
                }
            });
        }
        ended
    }

    /// Something went out: what stopped the queue is over. Not while it
    /// waits, since a later failure stopped it then.
    fn went_out(&self, room_id: &RoomId) {
        self.change(room_id, |queue| {
            if queue
                .stopped
                .as_ref()
                .is_some_and(|stopped| stopped.next == Next::Now)
            {
                queue.stopped = None;
            }
        });
    }

    /// The message failed for good and holds back what was queued after it.
    /// `reason`: why, where it is known.
    fn hold(&self, room_id: &RoomId, message: OwnedTransactionId, reason: Option<SendFailure>) {
        self.change(room_id, |queue| {
            queue.stopped = None;
            match queue
                .held_by
                .iter_mut()
                .find(|held| held.message == message)
            {
                Some(held) => held.reason = reason.or(held.reason.take()),
                None => queue.held_by.push(Held {
                    message,
                    since: 0,
                    reason,
                }),
            }
        });
    }

    /// The messages the queue itself holds as failed for good, by room, with
    /// when each was queued ([`Held::since`]): these and no others.
    pub(super) fn hold_only(&self, mut held: HeldByRoom) {
        let rooms = self.shown.borrow().keys().cloned().collect::<Vec<_>>();
        for room_id in rooms {
            held.entry(room_id).or_default();
        }
        for (room_id, messages) in held {
            self.change(&room_id, |queue| {
                let mut known = std::mem::take(&mut queue.held_by);
                for (message, since, stored) in messages {
                    let before = known.iter().position(|held| held.message == message);
                    if before.is_none() {
                        queue.stopped = None;
                    }
                    queue.held_by.push(Held {
                        message,
                        since,
                        reason: before
                            .and_then(|at| known.swap_remove(at).reason)
                            .or(stored),
                    });
                }
                // Not one that was sent again or deleted without a notice
                // of it: the others would wait for it for good.
                let held_by = &queue.held_by;
                (queue.order).retain(|one| held_by.iter().any(|held| held.message == *one));
            });
        }
    }

    /// The messages that had failed as the account started, in the order they
    /// go, of a room with something taken over ([`RoomQueue::order`]).
    pub(super) fn arrange(&self, room_id: &RoomId, order: Vec<OwnedTransactionId>) {
        self.change(room_id, |queue| queue.order = order);
    }

    /// Those of them after `message`.
    pub(super) fn behind(
        &self,
        room_id: &RoomId,
        message: &TransactionId,
    ) -> Vec<OwnedTransactionId> {
        let order = self.of(room_id).order;
        let after = order.iter().skip_while(|one| **one != *message).skip(1);
        after.cloned().collect()
    }

    /// The message is tried again, for the user, or left the queue (`gone`).
    fn let_go(&self, room_id: &RoomId, message: &TransactionId, gone: bool) {
        self.change(room_id, |queue| {
            queue.held_by.retain(|held| held.message != *message);
            queue.order.retain(|one| *one != *message);
            if gone
                && let Some(stopped) = &mut queue.stopped
                && stopped.cause.message.as_deref() == Some(message)
            {
                match stopped.next {
                    Next::Now => queue.stopped = None,
                    Next::By { .. } => stopped.cause.message = None,
                }
            }
        });
    }

    /// Whether this message holds back what was queued after it.
    fn held_by(&self, room_id: &RoomId, message: &TransactionId) -> bool {
        let held_by = self.of(room_id).held_by;
        held_by.iter().any(|held| held.message == *message)
    }

    /// Whether something of the room may be held for somebody's identity: also
    /// what was held in an earlier run, whose reason is not kept here.
    pub(super) fn waits_for_identity(&self, room_id: &RoomId) -> bool {
        self.of(room_id).held_by.iter().any(|held| {
            matches!(
                held.reason,
                None | Some(SendFailure::IdentityReplaced { .. })
            )
        })
    }

    /// What the room's queue does now.
    pub(super) fn of(&self, room_id: &RoomId) -> RoomQueue {
        self.shown
            .borrow()
            .get(room_id)
            .cloned()
            .unwrap_or_default()
    }

    /// What every room's queue does now, then again at each change.
    pub(super) fn follow(&self) -> watch::Receiver<HashMap<OwnedRoomId, RoomQueue>> {
        self.shown.subscribe()
    }
}

impl Gate {
    /// Whether a room's queue may be started.
    fn open(&self) -> bool {
        self.released.load(Ordering::SeqCst) && !self.closed.load(Ordering::SeqCst)
    }

    /// To hold while queueing something. Fails once the session is ending.
    pub(crate) async fn queueing(&self) -> Result<tokio::sync::RwLockReadGuard<'_, ()>> {
        let guard = self.queueing.read().await;
        if self.closed.load(Ordering::SeqCst) {
            return Err(BackendError::new(
                ErrorCode::Cancelled,
                "the session is ending",
            ));
        }
        Ok(guard)
    }

    /// Waits until the queue is released, for what goes out without the
    /// queue: a file uploaded straight away must wait just as the queue does
    /// until what is known of the encrypted rooms is there, or it could go up
    /// in plaintext to one of them. Fails once the session is ending.
    pub(crate) async fn released(&self) -> Result<()> {
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if self.closed.load(Ordering::SeqCst) {
                return Err(BackendError::new(
                    ErrorCode::Cancelled,
                    "the session is ending",
                ));
            }
            if self.released.load(Ordering::SeqCst) {
                return Ok(());
            }
            changed.await;
        }
    }

    /// Waits until sync has had a response since it last lost the
    /// homeserver, or for `limit` at most: whether the room turned
    /// encryption on while this device was offline comes with that response.
    /// (The SDK also asks the homeserver before an upload that would go
    /// unencrypted.) Fails once the session is ending.
    pub(crate) async fn caught_up_within(&self, limit: Duration) -> Result<()> {
        match matrix_sdk::timeout::timeout(self.caught_up(), limit).await {
            Ok(caught_up) => caught_up,
            Err(_) => {
                tracing::info!(?limit, "sync has not answered; going on without it");
                Ok(())
            }
        }
    }

    /// Waits until sync has had a response since it last lost the
    /// homeserver. Fails once the session is ending.
    async fn caught_up(&self) -> Result<()> {
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if self.closed.load(Ordering::SeqCst) {
                return Err(BackendError::new(
                    ErrorCode::Cancelled,
                    "the session is ending",
                ));
            }
            if !self.behind.load(Ordering::SeqCst) {
                return Ok(());
            }
            changed.await;
        }
    }

    fn fall_behind(&self) {
        self.behind.store(true, Ordering::SeqCst);
    }

    fn catch_up(&self) {
        if self.behind.swap(false, Ordering::SeqCst) {
            self.changed.notify_waiters();
        }
    }
}

/// Queued requests older than this are not sent by themselves any more. At
/// the next start, a message, an edit or a file is kept as failed, for the
/// user to send or delete; what shows no message of its own is dropped, and
/// also once it fails at that age.
pub(super) const STALE_AFTER: Duration = Duration::from_secs(7 * 24 * 60 * 60);

/// How long a room whose queue stopped on a recoverable failure waits before
/// it tries again, by how many times in a row it failed.
const PAUSES: [Duration; 4] = [
    Duration::from_secs(5),
    Duration::from_secs(10),
    Duration::from_secs(30),
    Duration::from_secs(60),
];

fn pause(failures: u32) -> Duration {
    PAUSES[(failures as usize).min(PAUSES.len() - 1)]
}

/// How long a room whose queue is held for its encryption waits before it
/// decides again: soon at first, since a room that must be encrypted is
/// usually known encrypted within moments, then at most every 30 seconds.
const ENCRYPTION_PAUSES: [Duration; 4] = [
    Duration::from_secs(2),
    Duration::from_secs(5),
    Duration::from_secs(10),
    Duration::from_secs(30),
];

fn encryption_pause(failures: u32) -> Duration {
    ENCRYPTION_PAUSES[(failures as usize).min(ENCRYPTION_PAUSES.len() - 1)]
}

/// Finishes, by itself, every write of a room's encryption that this device
/// began and that may not have reached the homeserver
/// (`Room::finish_encryption_write`): at the start, whenever such a write
/// fails, and after a pause that grows while it keeps failing, honoring the
/// delay a homeserver asks for. Runs for as long as the account is logged
/// in. A refusal ends a write; the room stays required to be encrypted.
pub(super) async fn finish_encryption_writes(active: Arc<Active>) {
    let mut failures: HashMap<OwnedRoomId, u32> = HashMap::new();
    loop {
        let woken = active.encryption_writes.notified();
        tokio::pin!(woken);
        woken.as_mut().enable();
        let mut next: Option<Duration> = None;
        let rooms = match active.client.rooms_with_encryption_writes().await {
            Ok(rooms) => rooms,
            Err(error) => {
                // Read again soon: a write on its way must not wait for
                // another to fail before it is finished.
                tracing::warn!(%error, "could not read the encryption writes on their way");
                next = Some(pause(0));
                Vec::new()
            }
        };
        if next.is_none() {
            failures.retain(|room_id, _| rooms.contains(room_id));
        }
        for room_id in rooms {
            let again = match active.client.get_room(&room_id) {
                // Bounded, so that one room never holds up the others.
                Some(room) => match matrix_sdk::timeout::timeout(
                    room.finish_encryption_write(),
                    Duration::from_secs(60),
                )
                .await
                {
                    Ok(Ok(matrix_sdk::room::EncryptionWriteFinished::Again(after))) => after,
                    Ok(Ok(_)) => {
                        failures.remove(&room_id);
                        continue;
                    }
                    Ok(Err(error)) => {
                        tracing::warn!(%room_id, %error, "could not finish turning encryption on");
                        None
                    }
                    Err(_) => {
                        tracing::warn!(%room_id, "finishing turning encryption on took too long");
                        None
                    }
                },
                // Not known here (yet): looked at again later.
                None => None,
            };
            let count = failures.entry(room_id).or_default();
            let delay = pause(*count).max(again.unwrap_or_default());
            *count = count.saturating_add(1);
            next = Some(next.map_or(delay, |next| next.min(delay)));
        }
        let was_woken = match next {
            Some(delay) => {
                tokio::select! {
                    () = &mut woken => true,
                    () = sleep(delay) => false,
                }
            }
            None => {
                woken.await;
                true
            }
        };
        // A write that just failed is not written again at once: a
        // homeserver that limits it asks for a moment.
        if was_woken {
            sleep(ENCRYPTION_PAUSES[0]).await;
        }
    }
}

fn stale(created_at: MilliSecondsSinceUnixEpoch, now: MilliSecondsSinceUnixEpoch) -> bool {
    let age = u64::from(now.0).saturating_sub(u64::from(created_at.0));
    age > STALE_AFTER.as_millis() as u64
}

/// What a local echo shows, as JSON: the content that will be sent, with
/// the extra fields the SDK's typed content drops.
pub(super) fn echo_content(echo: &LocalEcho) -> Option<Value> {
    match &echo.content {
        LocalEchoContent::Event {
            serialized_event, ..
        } => raw_value(&serialized_event.clone().into_raw().0),
        _ => None,
    }
}

/// What an edit in the queue edits and its new content, when `content` is
/// that of an edit.
pub(super) fn edit_of(content: &Value) -> Option<(String, Value)> {
    let relation = content.get("m.relates_to")?;
    if relation.get("rel_type")?.as_str()? != "m.replace" {
        return None;
    }
    Some((
        relation.get("event_id")?.as_str()?.to_owned(),
        content.get("m.new_content")?.clone(),
    ))
}

/// What failed for good in each room's queue, with when it was queued, and why
/// as far as the queue's store knows ([`stored_reason`]).
pub(super) type HeldByRoom =
    HashMap<OwnedRoomId, Vec<(OwnedTransactionId, u64, Option<SendFailure>)>>;

/// Why a request failed, where the queue's store says it in full: it waits for
/// the user's word on somebody's identity.
fn stored_reason(error: &QueueWedgeError) -> Option<SendFailure> {
    match error {
        QueueWedgeError::IdentityViolations { users } => Some(SendFailure::IdentityReplaced {
            user_ids: users.iter().map(ToString::to_string).collect(),
        }),
        _ => None,
    }
}

/// [`Held::since`] of a local echo.
fn held_since(echo: &LocalEcho) -> u64 {
    match echo_content(echo).as_ref().and_then(edit_of) {
        // The queue may send an edit first.
        Some(_) => 0,
        None => send_handle(echo).created_at.0.into(),
    }
}

/// Whether what failed with `error` is tried again without the user, now or
/// once the reason is gone.
pub(super) fn goes_by_itself(error: Option<&QueueWedgeError>) -> bool {
    match error {
        None => true,
        Some(QueueWedgeError::GenericApiError { msg }) => {
            // See `Active::resend_after_restore`, and how older versions kept
            // what they held back for encryption.
            msg.starts_with("wrong room state")
                || msg.starts_with("the room's encryption is not on")
                || msg.starts_with("Held back until the room is encrypted")
        }
        error => waits_for_user(error),
    }
}

/// Whether what failed with `error` holds back what was queued after it: not
/// what an older version held back, which is tried again by itself, nor a
/// reaction that is looked for first (`unsent`).
fn holds_room(error: &QueueWedgeError) -> bool {
    !matches!(error, QueueWedgeError::EncryptionHeld { hold } if hold.is_recoverable())
        && !super::unsent::is_looked_for(error)
}

/// Whether what failed with `error` waits for a new sign-in, for the room's
/// encryption, or for the user's word on somebody's identity.
fn waits_for_user(error: Option<&QueueWedgeError>) -> bool {
    matches!(
        error,
        Some(
            QueueWedgeError::EncryptionHeld { .. }
                | QueueWedgeError::ExpiredAccessToken
                | QueueWedgeError::IdentityViolations { .. }
        )
    )
}

/// Whether a send was refused because somebody in the room has another
/// identity than the one the user verified (`replaced`).
pub(super) fn waits_for_identity(error: &matrix_sdk::Error) -> bool {
    matches!(
        QueueWedgeError::from(error),
        QueueWedgeError::IdentityViolations { .. }
    )
}

/// Whether what failed with `error` and shows no message of its own stays in
/// the queue: not for somebody's identity, as nothing on screen would say so
/// or let the user answer.
fn waits_unseen(error: Option<&QueueWedgeError>) -> bool {
    waits_for_user(error) && !matches!(error, Some(QueueWedgeError::IdentityViolations { .. }))
        || error.is_some_and(super::unsent::is_looked_for)
}

/// What the queue holds from an earlier run: the content of each local echo
/// of an event, and what each deletion deletes, by transaction ID, and the
/// edits it holds: what each edits, the transaction ID of its own request
/// once it has one, and its new content.
#[derive(Default)]
pub(super) struct Queued {
    pub events: Vec<(String, Value)>,
    pub redactions: Vec<(String, String)>,
    /// By room: what each edits, the transaction ID of its own request,
    /// and its new content.
    pub edits: Vec<(OwnedRoomId, EditTarget, Option<String>, Value)>,
    /// What failed for good, by room: it holds back what comes after it.
    pub held_by: HeldByRoom,
    /// What was taken over from a replaced login, by room
    /// ([`RoomQueue::order`]).
    pub order: HashMap<OwnedRoomId, Vec<OwnedTransactionId>>,
    /// What was dropped for its age, which the user is told of.
    pub dropped: Vec<Lost>,
}

/// Forgets the edit sent with `txn_id` a while after the room's event
/// cache holds it as `event_id`, or after two minutes: what the message
/// says is then the homeserver's to tell. Each view stops using it as soon
/// as its own copy of the message has it back; the wait is for a timeline
/// that has not taken the cache's copy in yet.
async fn forget_once_held(
    active: &std::sync::Weak<Active>,
    room_id: &RoomId,
    txn_id: &TransactionId,
    event_id: &EventId,
) {
    const STEP: std::time::Duration = std::time::Duration::from_millis(500);
    // The account is held only while looking, so that signing out or
    // closing never waits for this.
    let held = async |active: &Active| {
        let room = active.client.get_room(room_id)?;
        let (cache, _handles) = crate::util::room_event_cache(&room).await?;
        cache.find_event(event_id).await.ok().flatten().map(|_| ())
    };
    for _ in 0..240 {
        let Some(active) = active.upgrade() else {
            return;
        };
        if held(&active).await.is_some() {
            break;
        }
        drop(active);
        matrix_sdk::sleep::sleep(STEP).await;
    }
    matrix_sdk::sleep::sleep(std::time::Duration::from_secs(30)).await;
    if let Some(active) = active.upgrade() {
        active.timelines.drop_queued_edit(txn_id.as_str());
    }
}

/// The edits waiting in the queue for a message being sent when the last
/// run ended: they go out once it is sent.
async fn waiting_edits(client: &Client) -> Vec<(OwnedRoomId, EditTarget, Option<String>, Value)> {
    let store = client.state_store();
    let rooms = match store.load_rooms_with_unsent_requests().await {
        Ok(rooms) => rooms,
        Err(error) => {
            tracing::warn!(%error, "could not read the rooms of the send queue");
            return Vec::new();
        }
    };
    let mut edits = Vec::new();
    for room_id in rooms {
        let Ok(mut waiting) = store.load_dependent_queued_requests(&room_id).await else {
            continue;
        };
        // The newest edit of a message is the one it goes out with.
        waiting.sort_by_key(|request| request.created_at);
        for request in waiting {
            let DependentQueuedRequestKind::EditEvent { new_content, .. } = request.kind else {
                continue;
            };
            let Some(content) = raw_value(&new_content.into_raw().0) else {
                continue;
            };
            let target = match request.parent_key.and_then(|key| key.into_event_id()) {
                Some(event_id) => EditTarget::Event(event_id.to_string()),
                None => EditTarget::Sent(request.parent_transaction_id.to_string()),
            };
            edits.push((room_id.clone(), target, None, content));
        }
    }
    edits
}

/// Holds the queue, keeps what is stale from being sent ([`STALE_AFTER`]),
/// and returns what is left. Runs before anything opens a room's queue: a
/// queue opened while the whole queue is enabled starts sending at once.
pub(super) async fn prepare(client: &Client) -> Queued {
    let queue = client.send_queue();
    queue.set_enabled(false).await;
    queue.enable_upload_progress(true);

    // Read before the echoes: an edit the queue puts into its message
    // meanwhile is then in that message's echo.
    let waiting = waiting_edits(client).await;
    let echoes = match queue.local_echoes().await {
        Ok(echoes) => echoes,
        Err(error) => {
            tracing::warn!(%error, "could not read the send queue");
            return Queued::default();
        }
    };
    let now = MilliSecondsSinceUnixEpoch::now();
    let mut kept = Queued {
        edits: waiting,
        ..Queued::default()
    };
    let (mut dropped, mut given_up) = (0, 0);
    for (room_id, echo) in echoes
        .into_iter()
        .flat_map(|(room_id, echoes)| echoes.into_iter().map(move |echo| (room_id.clone(), echo)))
    {
        let handle = send_handle(&echo);
        let send_error = match &echo.content {
            LocalEchoContent::Event { send_error, .. }
            | LocalEchoContent::Redaction { send_error, .. } => send_error.as_ref(),
            LocalEchoContent::React { .. } => None,
        };
        let mut failed = send_error.is_some_and(holds_room);
        if stale(handle.created_at, now) {
            if let Some(lost) = Lost::of(&room_id, &echo, true) {
                if !waits_unseen(send_error) {
                    match handle.abort().await {
                        Ok(true) => {
                            dropped += 1;
                            kept.dropped.push(lost);
                        }
                        Ok(false) => {}
                        Err(error) => tracing::warn!(%error, "could not drop a stale request"),
                    }
                    continue;
                }
            } else if goes_by_itself(send_error) {
                match handle.give_up().await {
                    Ok(true) => {
                        given_up += 1;
                        failed = true;
                    }
                    Ok(false) => tracing::warn!("a stale message could not be held"),
                    Err(error) => tracing::warn!(%error, "could not hold a stale message"),
                }
            }
        }
        if matches!(echo.content, LocalEchoContent::React { .. }) {
            continue;
        }
        if failed {
            kept.held_by.entry(room_id.clone()).or_default().push((
                echo.transaction_id.clone(),
                held_since(&echo),
                send_error.and_then(stored_reason),
            ));
        }
        if let Some(content) = echo_content(&echo) {
            if let Some((target, new_content)) = edit_of(&content) {
                kept.edits.push((
                    room_id.clone(),
                    EditTarget::Event(target),
                    Some(echo.transaction_id.to_string()),
                    new_content,
                ));
            }
            kept.events.push((echo.transaction_id.to_string(), content));
        } else if let LocalEchoContent::Redaction { redacts, .. } = &echo.content {
            kept.redactions
                .push((echo.transaction_id.to_string(), redacts.to_string()));
        }
    }
    // A file whose upload had just ended names what was uploaded now.
    if given_up > 0
        && let Ok(echoes) = queue.local_echoes().await
    {
        for echo in echoes.values().flatten() {
            let kept = (kept.events.iter_mut()).find(|(id, _)| *echo.transaction_id == **id);
            if let (Some((_, kept)), Some(content)) = (kept, echo_content(echo)) {
                *kept = content;
            }
        }
    }
    if dropped + given_up > 0 {
        tracing::info!(dropped, given_up, "queued requests older than seven days");
    }
    kept.order = taken_over(client, kept.held_by.keys()).await;
    kept
}

/// What failed in each of `rooms` where something was taken over from a
/// replaced login, in the order it goes ([`RoomQueue::order`]).
async fn taken_over(
    client: &Client,
    rooms: impl Iterator<Item = &OwnedRoomId>,
) -> HashMap<OwnedRoomId, Vec<OwnedTransactionId>> {
    let store = client.state_store();
    let mut all = HashMap::new();
    for room_id in rooms {
        let requests = match store.load_send_queue_requests(room_id).await {
            Ok(requests) => requests,
            Err(error) => {
                // Each then says by itself that it failed.
                tracing::warn!(%error, "could not read the order of what was taken over");
                continue;
            }
        };
        let failed = requests.iter().filter(|request| {
            request.error.as_ref().is_some_and(holds_room)
                && !super::unsent::shows_nothing(&request.kind)
        });
        let mut order: Vec<OwnedTransactionId> = Vec::new();
        for request in failed {
            let message = match &request.kind {
                QueuedRequestKind::MediaUpload { related_to, .. } => related_to,
                _ => &request.transaction_id,
            };
            if !order.contains(message) {
                order.push(message.clone());
            }
        }
        let taken = |error: &QueueWedgeError| super::unsent::is_taken_over(error);
        if (requests.iter()).any(|request| request.error.as_ref().is_some_and(taken)) {
            all.insert(room_id.clone(), order);
        }
    }
    all
}

/// Lets the messages `along` go as well, with the one before them that the
/// user sends again: those that were taken over from a replaced login.
pub(super) async fn retry_taken_over(room: &Room, along: &[OwnedTransactionId]) -> Result<()> {
    if along.is_empty() {
        return Ok(());
    }
    let retrying = |error: RoomSendQueueError| BackendError::internal(format!("retrying: {error}"));
    let (echoes, _) = room.send_queue().subscribe().await.map_err(retrying)?;
    for message in along {
        let Some(echo) = (echoes.iter()).find(|echo| echo.transaction_id == *message) else {
            continue;
        };
        let taken = matches!(&echo.content, LocalEchoContent::Event { send_error: Some(error), .. }
            if super::unsent::is_taken_over(error));
        if taken {
            let handle = send_handle(echo);
            handle.unwedge().await.map_err(retrying)?;
        }
    }
    Ok(())
}

/// Lets the queue send. The SDK only knows the rooms' state as the last run
/// left it until the first sync tells, but it takes no member list from then
/// as complete: what goes in an encrypted room asks for the room's members
/// first, so that nobody removed meanwhile gets a key.
pub(super) async fn release(active: Arc<Active>) {
    // Not while the session is shown as ended since an earlier run: refused,
    // each message would wait for the user, also where the homeserver was
    // wrong.
    let mut ended = active.ended.subscribe();
    while active.ended.get() {
        if ended.next().await.is_none() {
            return;
        }
    }
    // No wait for the run's first sync here: every message that would go in
    // plaintext asks the homeserver about its room first, and one to a room
    // the account left is refused by the homeserver. What older versions
    // kept of the rooms that must be encrypted is taken over first, and the
    // sends they held back for it are released to be decided again
    // (`Client::prepare_encryption_protection`).
    let prepared = active.client.prepare_encryption_protection().await;
    {
        // The session may have ended meanwhile.
        let _queueing = active.queue_gate.queueing.read().await;
        if active.queue_gate.closed.load(Ordering::SeqCst) {
            return;
        }
        active.queue_gate.released.store(true, Ordering::SeqCst);
        active.queue_gate.changed.notify_waiters();
        active.client.send_queue().set_enabled(true).await;
    }
    // A takeover that could not be done in whole is tried again by itself,
    // and the rooms whose sends it released then start again.
    let mut wait = Duration::from_secs(5);
    let mut result = prepared;
    while let Err(error) = result {
        tracing::warn!(%error, ?wait, "could not take over the older records of encrypted rooms");
        sleep(wait).await;
        wait = (wait * 2).min(Duration::from_secs(300));
        result = active.client.prepare_encryption_protection().await;
        if result.is_ok() {
            active.client.send_queue().set_enabled(true).await;
        }
    }
    // Sends an older version held back for encryption are released after a
    // moment, so that the page can first finish a move of one of them to
    // another room (it cancels the original): a text the user moved away
    // never goes in the room they moved it from.
    sleep(HELD_ROWS_WAIT).await;
    let mut wait = Duration::from_secs(5);
    while let Err(error) = active.client.release_rows_held_by_older_versions().await {
        tracing::warn!(%error, ?wait, "could not release the sends an older version held back");
        sleep(wait).await;
        wait = (wait * 2).min(Duration::from_secs(300));
    }
}

/// How long the sends an older version held back for encryption wait at the
/// start before they are decided again (see `release`).
const HELD_ROWS_WAIT: Duration = Duration::from_secs(60);

/// How often the rooms whose queue stopped are looked at, in case the
/// notice of a stop was missed.
const SWEEP: Duration = Duration::from_secs(30);

/// Marks the gate behind whenever sync loses the homeserver, and caught up
/// again at the next sync response. Runs for as long as the account is
/// logged in.
pub(super) async fn follow_sync(active: Arc<Active>) {
    let gate = &active.queue_gate;
    let lost = || {
        gate.fall_behind();
        active.client.was_away();
    };
    let mut states = active.sync.state();
    if matches!(states.get(), State::Offline | State::Error(_)) {
        lost();
    }
    let mut response = Box::pin(active.client.next_sync_response());
    let mut reach = active.reach.subscribe();
    // By the app, while it is in the background.
    let mut stopped = false;
    // Since when a sync gets no answer, or since the last one there was.
    let mut troubled: Option<Instant> = None;
    loop {
        // The syncs go on asking through refusals without going offline.
        // Trouble that is only told by now is the same trouble.
        troubled = (reach.get() != Reach::Well).then(|| troubled.unwrap_or_else(Instant::now));
        let left = troubled.map(|since| SYNC_WAIT.saturating_sub(since.elapsed()));
        tokio::select! {
            Some(_) = reach.next() => {}
            () = sleep(left.unwrap_or_default()),
                if left.is_some() && !gate.behind.load(Ordering::SeqCst) =>
            {
                lost();
            }
            () = sleep(SYNC_WAIT), if stopped => {
                stopped = false;
                active.client.was_away();
            }
            state = states.next() => match state {
                Some(State::Offline | State::Error(_)) => lost(),
                Some(state) => stopped = !matches!(state, State::Running),
                None => return,
            },
            () = &mut response => {
                gate.catch_up();
                troubled = None;
                response = Box::pin(active.client.next_sync_response());
            }
        }
    }
}

/// Makes every room that replaces a room that must be encrypted required
/// itself, durably, at the start and after each sync response, as soon as
/// the link is known (`Client::propagate_encryption_requirements`): the
/// requirement then no longer depends on the chain of rooms staying known.
/// Runs for as long as the account is logged in.
pub(super) async fn propagate_requirements(active: Arc<Active>) {
    loop {
        let response = active.client.next_sync_response();
        if let Err(error) = active.client.propagate_encryption_requirements().await {
            tracing::warn!(%error, "could not carry encryption requirements over to replacement rooms");
        }
        response.await;
    }
}

/// Why the encryption of a message's room held it back, if it did: as it
/// happened, or as the send queue kept it (a message shown again after a
/// restart).
fn encryption_hold(error: &matrix_sdk::Error) -> Option<EncryptionHold> {
    match error {
        matrix_sdk::Error::EncryptionHeld(hold) => Some(*hold),
        matrix_sdk::Error::SendQueueWedgeError(wedged) => match wedged.as_ref() {
            QueueWedgeError::EncryptionHeld { hold } => Some(*hold),
            _ => None,
        },
        _ => None,
    }
}

/// Whether a send failed because the homeserver takes no file that large:
/// refused by the homeserver (413, `M_TOO_LARGE`), or larger than the limit
/// it advertises, which the SDK checks before uploading.
fn too_large(error: &matrix_sdk::Error) -> bool {
    if matches!(
        error,
        matrix_sdk::Error::Media(matrix_sdk::media::MediaError::MediaTooLargeToUpload { .. })
    ) {
        return true;
    }
    error.as_client_api_error().is_some_and(|error| {
        error.status_code.as_u16() == 413 || error.error_kind() == Some(&ErrorKind::TooLarge)
    })
}

/// What the user has to do something about, from the error a message was not
/// sent with; `None` when Dirac goes on by itself. `recoverable`: the queue
/// tries it again. What an older version held back for the room's encryption
/// is kept as failed for good, and released to be tried again all the same
/// ([`release`]).
fn failure(error: &matrix_sdk::Error, recoverable: bool) -> Option<SendFailure> {
    match encryption_hold(error) {
        Some(EncryptionHold::Refused) => return Some(SendFailure::EncryptionRefused),
        Some(EncryptionHold::Reattach) => return Some(SendFailure::Reattach),
        Some(EncryptionHold::Storage | EncryptionHold::Checking | EncryptionHold::Waiting) => {
            return None;
        }
        None if recoverable => return None,
        None => {}
    }
    Some(match QueueWedgeError::from(error) {
        QueueWedgeError::ExpiredAccessToken => SendFailure::SignedOut,
        QueueWedgeError::MissingMediaContent => SendFailure::FileMissing,
        QueueWedgeError::IdentityViolations { users } => SendFailure::IdentityReplaced {
            user_ids: users.into_iter().map(Into::into).collect(),
        },
        QueueWedgeError::GenericApiError { msg } if msg == GIVEN_UP => SendFailure::TooOld,
        _ if too_large(error) => SendFailure::TooLarge,
        _ => match error.as_client_api_error() {
            Some(answer) if answer.error_kind() == Some(&ErrorKind::Forbidden) => {
                SendFailure::Forbidden
            }
            Some(answer) => SendFailure::Refused {
                code: answer.status_code.as_u16(),
            },
            None => SendFailure::Other,
        },
    })
}

/// Whether a send was refused with a web page, which the network may have
/// answered instead of the homeserver.
fn with_a_page(error: &matrix_sdk::Error) -> bool {
    (error.as_client_api_error()).is_some_and(|answer| !crate::error::by_homeserver(answer))
}

/// Has what the network, and not the homeserver, refused with a web page of
/// its own go again: `false` when it was the homeserver, or it is gone.
async fn not_refused(active: &Active, room_id: &RoomId, message: &TransactionId) -> bool {
    let Some(room) = active.client.get_room(room_id) else {
        return false;
    };
    if super::web_page::homeserver_answers(&active.client).await {
        return false;
    }
    let echoes = match active.client.send_queue().local_echoes().await {
        Ok(mut echoes) => echoes.remove(room_id).unwrap_or_default(),
        Err(error) => {
            tracing::warn!(%error, "could not read what the network refused");
            return false;
        }
    };
    let Some(echo) = echoes.iter().find(|echo| echo.transaction_id == *message) else {
        return false;
    };
    // Stopped first, as after any other failure of the network: it goes
    // after a pause.
    room.send_queue().set_enabled(false);
    match send_handle(echo).unwedge().await {
        Ok(()) => true,
        Err(error) => {
            tracing::warn!(%error, "could not try again what the network refused");
            room.send_queue().set_enabled(true);
            false
        }
    }
}

/// The queue's word, with a refusal that was the network's own taken for the
/// failure of the network it is.
async fn judged(
    active: &Active,
    room_id: &RoomId,
    mut update: RoomSendQueueUpdate,
) -> RoomSendQueueUpdate {
    if let RoomSendQueueUpdate::SendError {
        transaction_id,
        error,
        is_recoverable,
    } = &mut update
        && !*is_recoverable
        && with_a_page(error)
    {
        *is_recoverable = Box::pin(not_refused(active, room_id, transaction_id)).await;
    }
    update
}

/// Why a message waits, from the error it was not sent with, as far as it
/// tells.
fn wait_reason(error: &matrix_sdk::Error) -> SendWaitReason {
    match encryption_hold(error) {
        Some(EncryptionHold::Storage) => return SendWaitReason::Storage,
        Some(EncryptionHold::Checking) => return SendWaitReason::EncryptionCheck,
        Some(_) => return SendWaitReason::Encryption,
        None => {}
    }
    let matrix_sdk::Error::Http(error) = error else {
        return SendWaitReason::Unknown;
    };
    // A request that needed another first fails with that one's error.
    let mut error: &matrix_sdk::HttpError = error;
    while let matrix_sdk::HttpError::Cached(inner)
    | matrix_sdk::HttpError::RefreshToken(matrix_sdk::RefreshTokenError::MatrixAuth(
        inner,
    )) = error
    {
        error = inner;
    }
    if let Some(answer) = error.as_client_api_error() {
        if answer.status_code.is_client_error() && !crate::error::by_homeserver(answer) {
            return SendWaitReason::NoConnection;
        }
        let code = answer.status_code.as_u16();
        return if matches!(code, 429 | 503) {
            SendWaitReason::Refused
        } else {
            SendWaitReason::Status { code }
        };
    }
    if error.is_unanswered() {
        return SendWaitReason::NoAnswer;
    }
    match error {
        matrix_sdk::HttpError::Reqwest(_) | matrix_sdk::HttpError::Transport(_) => {
            SendWaitReason::NoConnection
        }
        _ => SendWaitReason::Unknown,
    }
}

/// Where the sending of a local echo stands. `state` is what the SDK's
/// timeline says of the message, `since` when the user sent it, and `queue`
/// what its room's queue does. The two change at different moments; in any
/// combination, a message Dirac goes on with by itself never reads as
/// failed.
pub(super) fn shown_state(
    state: &EventSendState,
    since: u64,
    message: Option<&TransactionId>,
    queue: &RoomQueue,
) -> SendState {
    let error = match state {
        EventSendState::Sent { .. } => return SendState::Sent,
        // Its file is on its way, whatever happened before.
        EventSendState::NotSentYet {
            progress: Some(progress),
        } => {
            return SendState::Pending {
                since,
                progress: Some(Progress {
                    current: progress.progress.current as u64,
                    total: progress.progress.total as u64,
                }),
            };
        }
        // Not known to have failed: queued, or shown again by a timeline
        // opened since, which starts without the failures so far.
        EventSendState::NotSentYet { progress: None } => None,
        EventSendState::SendingFailed {
            error,
            is_recoverable,
        } => {
            // One before it says that it failed.
            let first = queue.order.first();
            if super::unsent::is_taken_over(&QueueWedgeError::from(&**error))
                && first.is_some_and(|first| Some(&**first) != message)
                && message.is_some_and(|message| queue.order.iter().any(|one| *one == *message))
            {
                return SendState::Waiting {
                    since,
                    reason: SendWaitReason::Earlier,
                    until: None,
                    for_homeserver: false,
                };
            }
            let held = message
                .is_some_and(|message| queue.held_by.iter().any(|held| held.message == *message));
            // Refused with a web page: failed once it is known that the
            // homeserver meant it (`keep_going`).
            let known = held || !with_a_page(error);
            if let Some(reason) = failure(error, *is_recoverable).filter(|_| known) {
                // A timeline opened since has the failure without its reason.
                let known = queue
                    .held_by
                    .iter()
                    .find(|held| Some(&*held.message) == message)
                    .and_then(|held| held.reason.clone());
                let reason = match (reason, known) {
                    (SendFailure::Other, Some(known)) => known,
                    (reason, _) => reason,
                };
                return SendState::Failed {
                    reason,
                    error: crate::error::sdk_message(error),
                };
            }
            Some(error)
        }
    };
    if let Some(Stopped { cause, next }) = &queue.stopped {
        let own = message.is_some() && cause.message.as_deref() == message;
        let reason = match &cause.failure {
            Some(failure) if own => {
                return SendState::Failed {
                    reason: failure.clone(),
                    error: String::new(),
                };
            }
            Some(_) => SendWaitReason::Earlier,
            None => cause.reason.clone(),
        };
        return match next {
            Next::Now => SendState::Retrying { since, reason },
            Next::By {
                until,
                for_homeserver,
            } => SendState::Waiting {
                since,
                reason,
                until: Some(*until),
                for_homeserver: *for_homeserver,
            },
        };
    }
    let holding = || {
        queue
            .held_by
            .iter()
            .filter(|held| held.since <= since && Some(&*held.message) != message)
    };
    // Held by an edit for somebody's identity: the message edited may be far
    // up, or not loaded. This one waits for the same word of the user, who can
    // give it here. A message that holds it stands right above, and says so.
    if error.is_none()
        && holding().next().is_some()
        && holding().all(|held| {
            held.since == 0 && matches!(held.reason, Some(SendFailure::IdentityReplaced { .. }))
        })
    {
        let mut waits_for = Vec::new();
        for held in holding() {
            if let Some(SendFailure::IdentityReplaced { user_ids }) = &held.reason {
                for user_id in user_ids {
                    if !waits_for.contains(user_id) {
                        waits_for.push(user_id.clone());
                    }
                }
            }
        }
        return SendState::Failed {
            reason: SendFailure::IdentityReplaced {
                user_ids: waits_for,
            },
            error: String::new(),
        };
    }
    let is_held = holding().next().is_some();
    match error {
        // The room's queue does not say yet that it stopped, or no longer:
        // it goes on either way.
        Some(error) => SendState::Retrying {
            since,
            reason: wait_reason(error),
        },
        None if is_held => SendState::Waiting {
            since,
            reason: SendWaitReason::Earlier,
            until: None,
            for_homeserver: false,
        },
        None => SendState::Pending {
            since,
            progress: None,
        },
    }
}

/// `pause`, or longer while the homeserver's rate limit pauses every request
/// to it (`matrix_sdk::homeserver_refused_until`).
pub(super) fn past_refusal(active: &Active, pause: Duration) -> Duration {
    let refused = matrix_sdk::homeserver_refused_until(&active.client.homeserver())
        .map(|until| until.saturating_duration_since(matrix_sdk::ruma::time::Instant::now()))
        .unwrap_or_default();
    pause.max(refused)
}

/// `pause`, or longer: never before the homeserver's refusal is over, as the
/// send would only wait at its gate, nor before the time it asked for when it
/// refused the room's last send, which may be this account's own limit.
fn restart_after(active: &Active, room: &Room, pause: Duration) -> Duration {
    past_refusal(active, pause).max(room.send_queue().asked_to_wait())
}

/// Waits out a stopped queue's pause, then until sync has had a response if
/// it lost the homeserver meanwhile, for `limit` at most: whether a room
/// turned encryption on while this device was offline comes with that
/// response, as for a file uploaded straight away. `ticket`: the wait, begun
/// by [`Waits::start`], which shows it meanwhile. Says whether the queue may
/// start again: not when the session ended, nor when a retry or a later stop
/// replaced this wait. `heard`: once it is over, the rest of the pause is not
/// waited for.
async fn may_restart(
    gate: &Gate,
    room_id: &RoomId,
    ticket: u64,
    pause: Duration,
    heard: impl Future<Output = ()>,
    limit: Duration,
) -> Option<Restart> {
    let restart = tokio::select! {
        () = sleep(pause) => Restart::Due,
        () = heard => Restart::Sooner,
    };
    if !limit.is_zero()
        && gate.behind.load(Ordering::SeqCst)
        && gate.waits.for_homeserver(room_id, ticket, limit)
    {
        let _ = gate.caught_up_within(limit).await;
    }
    (gate.waits.end(room_id, Some(ticket)) && gate.open()).then_some(restart)
}

/// Why a stopped queue starts again.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Restart {
    /// Its pause is over.
    Due,
    /// The homeserver was heard of before that.
    Sooner,
}

/// How long after a send was cut it goes again where nothing else was: no
/// sync's answer is waited for then, which else sets the pace.
const CUT_ALONE: Duration = Duration::from_millis(300);

/// The restarts of a room's queue before their pause was over, since
/// something last went out: a connection that comes and goes every few
/// seconds, or one that only the syncs get through, does not have a message
/// sent without a pause.
#[derive(Clone, Copy, Debug)]
struct Sooner {
    last: Instant,
    times: u32,
}

/// How many such restarts there may be one right after the other, each once
/// the homeserver was heard of again: a device that changes its network often
/// loses more than one, as its old connections go and the new ones come. A
/// browser sends a request once; elsewhere the transport itself sends it
/// again a few times before it fails.
const SOONER_IN_A_ROW: u32 = if cfg!(target_family = "wasm") { 3 } else { 1 };

/// The least time between two such restarts after those, doubled with each up
/// to [`SOONER_AT_MOST`].
const SOONER_EVERY: Duration = Duration::from_secs(15);
const SOONER_AT_MOST: Duration = Duration::from_secs(120);

impl Sooner {
    /// Counts one more.
    fn again(before: Option<Self>) -> Self {
        Self {
            last: Instant::now(),
            times: before.map_or(0, |before| before.times) + 1,
        }
    }

    /// Whether there may be another by now, where there may be `in_a_row`
    /// one right after the other.
    fn may(&self, in_a_row: u32) -> bool {
        let Some(more) = self.times.checked_sub(in_a_row) else {
            return true;
        };
        let every = SOONER_EVERY * (1 << more.min(8));
        self.last.elapsed() >= every.min(SOONER_AT_MOST)
    }
}

/// Sets `redactions` to the redactions the queue holds, by transaction, and
/// tells the search index: each withholds its room while it waits. One that
/// left the queue unseen was sent, or may have been: it counts as accepted,
/// which takes it out of the index; its sync would bring it anyway. Says
/// whether the queue could be read.
async fn queued_redactions(
    active: &Active,
    queue: &matrix_sdk::send_queue::SendQueue,
    redactions: &mut HashMap<OwnedTransactionId, Option<OwnedEventId>>,
) -> bool {
    // Those queued, and those waiting for the event they redact to be sent,
    // which name it once it was.
    match queue.waiting_redactions().await {
        Ok(waiting) => {
            let before = std::mem::take(redactions);
            // One that could not be written down is read again: until all
            // are, search is not told they are known.
            let mut written = true;
            for redaction in waiting {
                let redacts = redaction.redacts.as_ref().map_or("", |id| id.as_str());
                written &= active
                    .search_redaction_queued(
                        redaction.transaction_id.as_str(),
                        redaction.room_id.as_str(),
                        redacts,
                    )
                    .await
                    .is_ok();
                redactions.insert(redaction.transaction_id, redaction.redacts);
            }
            for transaction_id in before.keys() {
                if !redactions.contains_key(transaction_id) {
                    active
                        .search_redaction_accepted(transaction_id.as_str())
                        .await;
                }
            }
            written
        }
        Err(error) => {
            tracing::warn!(%error, "could not read the send queue's redactions");
            false
        }
    }
}

/// Reads the redactions the queue holds (`queued_redactions`) until it
/// can, then tells search they are known. Search waits until then: a room
/// with one waiting is not to be read meanwhile, and no room is.
async fn know_queued(
    active: &Active,
    queue: &matrix_sdk::send_queue::SendQueue,
    redactions: &mut HashMap<OwnedTransactionId, Option<OwnedEventId>>,
) {
    let mut wait = Duration::from_secs(1);
    while !(queued_redactions(active, queue, redactions).await && active.search_queue_known().await)
    {
        sleep(wait).await;
        wait = (wait * 2).min(Duration::from_secs(60));
    }
}

/// What a local echo is, if it shows no message of its own.
fn without_message(echo: &LocalEcho) -> Option<DroppedSendKind> {
    match &echo.content {
        LocalEchoContent::Redaction { .. } => Some(DroppedSendKind::Deletion),
        LocalEchoContent::React { .. } => Some(DroppedSendKind::Reaction),
        LocalEchoContent::Event {
            serialized_event, ..
        } => kind_without_message(serialized_event.raw().1),
    }
}

/// What an event of this type is, if it shows no message of its own.
pub(super) fn kind_without_message(event_type: &str) -> Option<DroppedSendKind> {
    match event_type {
        "m.reaction" => Some(DroppedSendKind::Reaction),
        "m.room.redaction" => Some(DroppedSendKind::Deletion),
        "m.poll.response" | "org.matrix.msc3381.poll.response" => Some(DroppedSendKind::Vote),
        "m.poll.end" | "org.matrix.msc3381.poll.end" => Some(DroppedSendKind::PollEnd),
        _ => None,
    }
}

#[cfg(test)]
pub(super) fn shows_message(echo: &LocalEcho) -> bool {
    without_message(echo).is_none()
}

/// Whether what was queued at `created_at` is too old to go by itself.
pub(super) fn too_old(created_at: MilliSecondsSinceUnixEpoch) -> bool {
    stale(created_at, MilliSecondsSinceUnixEpoch::now())
}

/// What marks a request that was given up on for its age.
pub(super) fn give_up() -> QueueWedgeError {
    QueueWedgeError::GenericApiError {
        msg: GIVEN_UP.to_owned(),
    }
}

/// Whether a request was given up on for its age.
pub(super) fn given_up(error: Option<&QueueWedgeError>) -> bool {
    matches!(error, Some(QueueWedgeError::GenericApiError { msg }) if msg == GIVEN_UP)
}

/// Something without a message of its own that is not sent any more.
pub(super) struct Lost {
    pub what: DroppedSendKind,
    pub room_id: OwnedRoomId,
    /// What it acted on.
    pub event_id: Option<OwnedEventId>,
    /// It was tried until it was too old, rather than refused.
    pub gave_up: bool,
    /// Somebody in the room has another identity than the verified one.
    pub identity_replaced: bool,
}

impl Lost {
    pub(super) fn of(room_id: &RoomId, echo: &LocalEcho, gave_up: bool) -> Option<Self> {
        let event_id = match &echo.content {
            LocalEchoContent::Redaction { redacts, .. } => Some(redacts.clone()),
            _ => echo_content(echo)
                .as_ref()
                .and_then(|content| content.pointer("/m.relates_to/event_id")?.as_str())
                .and_then(|id| id.try_into().ok()),
        };
        Some(Self {
            what: without_message(echo)?,
            room_id: room_id.to_owned(),
            event_id,
            gave_up,
            identity_replaced: matches!(
                &echo.content,
                LocalEchoContent::Event {
                    send_error: Some(QueueWedgeError::IdentityViolations { .. }),
                    ..
                }
            ),
        })
    }
}

/// Takes everything refused for good, or too old, that shows no message of
/// its own out of the queue, and tells the user: nothing on screen would say
/// that it is not sent. Not what waits for the user to sign in again. A
/// message refused for good stays, holding back what comes after it. Reads
/// the queue rather than one failure's notice, which may be missed or long
/// over. Says whether nothing is left to take out.
async fn drop_refused(active: &Active, queue: &matrix_sdk::send_queue::SendQueue) -> bool {
    let echoes = match queue.local_echoes().await {
        Ok(echoes) => echoes,
        Err(error) => {
            tracing::warn!(%error, "could not read what the queue refused");
            return false;
        }
    };
    let mut all = true;
    let mut held = HeldByRoom::new();
    for (room_id, echo) in echoes
        .into_iter()
        .flat_map(|(room_id, echoes)| echoes.into_iter().map(move |echo| (room_id.clone(), echo)))
    {
        let (LocalEchoContent::Event { send_error, .. }
        | LocalEchoContent::Redaction { send_error, .. }) = &echo.content
        else {
            continue;
        };
        let handle = send_handle(&echo);
        let refused = send_error.is_some();
        let now = MilliSecondsSinceUnixEpoch::now();
        let lost = Lost::of(&room_id, &echo, !refused);
        let waits = match &lost {
            Some(_) => waits_unseen(send_error.as_ref()),
            None => refused || waits_for_user(send_error.as_ref()),
        };
        if waits {
            if let Some(error) = send_error.as_ref().filter(|error| holds_room(error)) {
                held.entry(room_id).or_default().push((
                    echo.transaction_id.clone(),
                    held_since(&echo),
                    stored_reason(error),
                ));
            }
            continue;
        }
        let Some(lost) = lost.filter(|_| refused || stale(handle.created_at, now)) else {
            continue;
        };
        let taken = if refused {
            handle.abort_if_wedged().await
        } else {
            handle.abort_if_wedged_or_queued().await
        };
        match taken {
            Ok(true) => {
                tracing::warn!(what = ?lost.what, refused, "dropped what does not get through");
                tell_dropped(active, lost);
            }
            // Gone, or tried again, meanwhile.
            Ok(false) => {}
            Err(error) => {
                tracing::warn!(%error, "could not drop what the homeserver refused");
                all = false;
            }
        }
    }
    active.queue_gate.waits.hold_only(held);
    all
}

/// Adds to what the user is told was dropped (`Session::dropped`). Several
/// tasks do so, maybe at the same moment.
pub(super) fn tell_dropped(active: &Active, lost: Lost) {
    active.dropped.update(|dropped| {
        let now = u64::from(MilliSecondsSinceUnixEpoch::now().0);
        let id = dropped.last().map_or(now, |last| now.max(last.id + 1));
        dropped.push(DroppedSend {
            id,
            what: lost.what,
            room_id: lost.room_id.into(),
            event_id: lost.event_id.map(Into::into),
            gave_up: lost.gave_up,
            identity_replaced: lost.identity_replaced,
        });
        if dropped.len() > MOST_DROPPED {
            dropped.remove(0);
        }
    });
}

/// How many dropped sends the session names at most, the last ones.
const MOST_DROPPED: usize = 16;

pub(super) fn send_handle(echo: &LocalEcho) -> &matrix_sdk::send_queue::SendHandle {
    match &echo.content {
        LocalEchoContent::Event { send_handle, .. }
        | LocalEchoContent::React { send_handle, .. }
        | LocalEchoContent::Redaction { send_handle, .. } => send_handle,
    }
}

/// Starts each room's queue again after a recoverable failure stopped it,
/// keeps the content of local echoes for showing them, and takes what this
/// client redacts out of the search index once the homeserver accepts it.
/// Runs for as long as the account is logged in.
pub(super) async fn keep_going(active: Arc<Active>) {
    let queue = active.client.send_queue();
    // The errors are read from here as well, in order with what went out,
    // rather than from `subscribe_errors`.
    let mut updates = queue.subscribe();
    // Recoverable failures in a row, by room.
    let mut failures: HashMap<OwnedRoomId, u32> = HashMap::new();
    let mut sooner: HashMap<OwnedRoomId, Sooner> = HashMap::new();
    let mut waiting: FuturesUnordered<
        matrix_sdk::BoxFuture<'static, (OwnedRoomId, Option<Restart>)>,
    > = FuturesUnordered::new();
    // The redactions queued, by transaction: what each removes. Those an
    // earlier run queued are read from the queue's store, after subscribing,
    // so that none is missed between the two.
    let mut redactions: HashMap<OwnedTransactionId, Option<OwnedEventId>> = HashMap::new();
    know_queued(&active, &queue, &mut redactions).await;
    // Rooms with a restart on its way, with how many waits each has on its
    // way: an earlier wait a later stop replaced ends too, and must not make
    // the room look as if none were coming (the sweep would then start yet
    // another, replacing the one that would restart it).
    let mut scheduled: HashMap<OwnedRoomId, usize> = HashMap::new();
    let mut next_sweep = Box::pin(sleep(Duration::ZERO));
    // Whether the queue may hold something refused for good that shows no
    // message: from an earlier run, or as its notice was missed or the queue
    // could not be read.
    let mut undropped = true;
    loop {
        tokio::select! {
            // A room whose queue stopped with no restart on its way (its
            // notice was missed, or came while this was busy) gets one.
            () = &mut next_sweep => {
                next_sweep = Box::pin(sleep(SWEEP));
                undropped = undropped && !Box::pin(drop_refused(&active, &queue)).await;
                if !active.queue_gate.open() {
                    continue;
                }
                for room in active.client.joined_rooms() {
                    let room_id = room.room_id().to_owned();
                    if !room.send_queue().needs_restart() || scheduled.contains_key(&room_id) {
                        continue;
                    }
                    let delay = restart_after(&active, &room, pause(failures.get(&room_id).copied().unwrap_or_default()));
                    let ticket = active.queue_gate.waits.start(&room_id, !room.send_queue().is_enabled(), None, delay);
                    *scheduled.entry(room_id.clone()).or_default() += 1;
                    let active = active.clone();
                    waiting.push(Box::pin(async move {
                        let restart = may_restart(&active.queue_gate, &room_id, ticket, delay, std::future::pending(), SYNC_WAIT).await;
                        (room_id, restart)
                    }));
                }
            }
            update = updates.recv() => match update {
                Ok(update) => match judged(&active, &update.room_id, update.update).await {
                    RoomSendQueueUpdate::NewLocalEvent(echo) => {
                        if let LocalEchoContent::Redaction { redacts, .. } = &echo.content {
                            let _ = active
                                .search_redaction_queued(
                                    echo.transaction_id.as_str(),
                                    update.room_id.as_str(),
                                    redacts.as_str(),
                                )
                                .await;
                            redactions.insert(echo.transaction_id.clone(), Some(redacts.clone()));
                        }
                        if let Some(content) = echo_content(&echo) {
                            if let Some((target, new_content)) = edit_of(&content) {
                                let known = match active.client.get_room(&update.room_id) {
                                    Some(room) => edits_known_here(&room, &target).await,
                                    None => HashSet::new(),
                                };
                                active.timelines.queue_edit(
                                    EditTarget::Event(target),
                                    Some(echo.transaction_id.to_string()),
                                    new_content,
                                    known,
                                );
                            }
                            active.timelines.remember(echo.transaction_id.as_str(), content);
                        }
                    }
                    RoomSendQueueUpdate::SendError { transaction_id, error, is_recoverable: true } => {
                        let room_id = update.room_id;
                        let count = failures.entry(room_id.clone()).or_default();
                        // Held for the room's encryption: decided again soon,
                        // with no wait for sync on top, since each decision
                        // asks the homeserver itself.
                        let encryption = matches!(*error, matrix_sdk::Error::EncryptionHeld(_));
                        let delay = if encryption { encryption_pause(*count) } else { pause(*count) };
                        let room = active.client.get_room(&room_id);
                        let delay = match &room {
                            Some(room) => restart_after(&active, room, delay),
                            None => past_refusal(&active, delay),
                        };
                        let limit = if encryption { Duration::ZERO } else { SYNC_WAIT };
                        // What the network failed goes as soon as sync is
                        // answered again, which shows that it is back.
                        let network = with_a_page(&error)
                            || match wait_reason(&error) {
                                SendWaitReason::NoConnection
                                | SendWaitReason::NoAnswer
                                | SendWaitReason::Unknown => true,
                                // Not where the homeserver refused to say.
                                SendWaitReason::EncryptionCheck => room
                                    .as_ref()
                                    .is_none_or(|room| !room.encryption_question_refused()),
                                _ => false,
                            };
                        // A homeserver that refuses everything is not asked
                        // by each room: what it refused goes once it takes
                        // requests again, whichever showed that. Once: one
                        // that serves the others and refuses this again is
                        // asked at the pace of the pauses.
                        let refusing =
                            matrix_sdk::homeserver_refusing(&active.client.homeserver())
                                .filter(|refusing| !refusing.borrow().is_nothing());
                        let heard = match sooner.get(&room_id) {
                            None => network || refusing.is_some(),
                            Some(sooner) => network && sooner.may(SOONER_IN_A_ROW),
                        };
                        let answer = active.client.next_sync_response();
                        let least = match &room {
                            Some(room) => restart_after(&active, room, Duration::ZERO),
                            None => past_refusal(&active, Duration::ZERO),
                        };
                        // A send that was cut may end after sync was
                        // answered again: nothing is waited for then.
                        let back = cfg!(not(target_family = "wasm"))
                            && active.reach.get() == Reach::Well
                            && active.client.http_client().unreachable_since().is_none();
                        let asked_to_wait = {
                            let room = room.clone();
                            move || room.map(|room| room.send_queue().asked_to_wait()).unwrap_or_default()
                        };
                        let heard = async move {
                            if !heard {
                                return std::future::pending().await;
                            }
                            if let Some(mut refusing) = refusing {
                                let _ = refusing.wait_for(|refusing| refusing.is_nothing()).await;
                                // It may have asked for longer in this room.
                                sleep(asked_to_wait()).await;
                            } else if back {
                                sleep(least.max(CUT_ALONE)).await;
                            } else {
                                // Told once what the answer brought is taken in.
                                answer.await;
                                sleep(least).await;
                            }
                        };
                        *count = count.saturating_add(1);
                        // One that failed by itself lets the messages behind
                        // it go on.
                        let stopped = room.is_none_or(|room| !room.send_queue().is_enabled());
                        tracing::info!(%room_id, ?delay, stopped, "a request failed; trying again later");
                        let cause = Cause::of(transaction_id, &error);
                        let ticket = active.queue_gate.waits.start(&room_id, stopped, Some(cause), delay);
                        // It may be too old to be tried again.
                        undropped = true;
                        *scheduled.entry(room_id.clone()).or_default() += 1;
                        let active = active.clone();
                        waiting.push(Box::pin(async move {
                            let restart = may_restart(&active.queue_gate, &room_id, ticket, delay, heard, limit).await;
                            (room_id, restart)
                        }));
                    }
                    RoomSendQueueUpdate::SendError { transaction_id, error, is_recoverable: false } => {
                        active
                            .timelines
                            .queued_edit_failed(transaction_id.as_str(), true);
                        // A send refused because the account is no longer in
                        // the room, on a homeserver that did not tell the
                        // sync.
                        if matches!(error.client_api_error_kind(), Some(ErrorKind::Forbidden)) {
                            active.check_in_background(&update.room_id);
                        }
                        let reason = failure(&error, false);
                        let replaced = matches!(reason, Some(SendFailure::IdentityReplaced { .. }));
                        undropped = !Box::pin(drop_refused(&active, &queue)).await;
                        // Not what was dropped: nothing waits for it.
                        let waits = &active.queue_gate.waits;
                        if undropped || waits.held_by(&update.room_id, &transaction_id) {
                            waits.hold(&update.room_id, transaction_id, reason);
                        }
                        if undropped {
                            next_sweep = Box::pin(sleep(Duration::from_secs(5)));
                        }
                        if replaced {
                            // The user may have answered while it was
                            // refused, before it could be found held.
                            active.send_what_was_held().await;
                        }
                    }
                    RoomSendQueueUpdate::RetryEvent { transaction_id } => {
                        active.queue_gate.waits.let_go(&update.room_id, &transaction_id, false);
                        active
                            .timelines
                            .queued_edit_failed(transaction_id.as_str(), false);
                    }
                    RoomSendQueueUpdate::CancelledLocalEvent { transaction_id } => {
                        active.queue_gate.waits.let_go(&update.room_id, &transaction_id, true);
                        active.timelines.drop_queued_edit(transaction_id.as_str());
                        if redactions.remove(&transaction_id).is_some() {
                            active.search_redaction_dropped(transaction_id.as_str()).await;
                        } else if !Box::pin(queued_redactions(&active, &queue, &mut redactions))
                            .await
                        {
                            // An event deleted while it was being sent is
                            // redacted once it is: that redaction waits in
                            // the queue under a transaction of its own, and
                            // withholds its room from now on. Unread, the
                            // queue is unknown until it is read.
                            active.search_queue_unknown();
                            Box::pin(know_queued(&active, &queue, &mut redactions)).await;
                        }
                    }
                    RoomSendQueueUpdate::ReplacedLocalEvent { transaction_id, new_content } => {
                        if let Some(content) = raw_value(&new_content.into_raw().0) {
                            active.timelines.remember(transaction_id.as_str(), content);
                        }
                    }
                    RoomSendQueueUpdate::SentEvent { transaction_id, event_id } => {
                        failures.remove(&update.room_id);
                        sooner.remove(&update.room_id);
                        active.queue_gate.waits.went_out(&update.room_id);
                        active.queue_gate.waits.let_go(&update.room_id, &transaction_id, true);
                        // An edit kept for the message by its transaction
                        // goes by its event ID now; a sent edit is forgotten
                        // once the room's events hold it.
                        if active
                            .timelines
                            .message_sent(transaction_id.as_str(), event_id.as_str())
                        {
                            let active = Arc::downgrade(&active);
                            let room_id = update.room_id.clone();
                            let (txn_id, event_id) = (transaction_id.clone(), event_id.clone());
                            matrix_sdk::executor::spawn(async move {
                                forget_once_held(&active, &room_id, &txn_id, &event_id).await;
                            });
                        }
                        if redactions.remove(&transaction_id).is_some() {
                            active
                                .search_redaction_accepted(transaction_id.as_str())
                                .await;
                        }
                    }
                    _ => {}
                },
                // Updates were missed: no room is readable until the
                // redactions still queued were read again, which is tried
                // until it can be. One that left meanwhile counts as
                // accepted. The stopped rooms are looked at now.
                Err(RecvError::Lagged(_)) => {
                    next_sweep = Box::pin(sleep(Duration::ZERO));
                    undropped = true;
                    active.search_queue_unknown();
                    Box::pin(know_queued(&active, &queue, &mut redactions)).await;
                }
                Err(RecvError::Closed) => return,
            },
            Some((room_id, restart)) = waiting.next() => {
                if let Some(count) = scheduled.get_mut(&room_id) {
                    *count -= 1;
                    if *count == 0 {
                        scheduled.remove(&room_id);
                    }
                }
                if restart == Some(Restart::Sooner) {
                    let before = sooner.get(&room_id).copied();
                    sooner.insert(room_id.clone(), Sooner::again(before));
                    // The homeserver was there again: the pause does not grow
                    // for it, as it does while the homeserver stays away.
                    if let Some(count) = failures.get_mut(&room_id) {
                        *count = count.saturating_sub(1);
                    }
                }
                if restart.is_some()
                    && let Some(room) = active.client.get_room(&room_id)
                {
                    room.send_queue().set_enabled(true);
                }
            }
        }
    }
}

/// Starts a room's queue again at once, for a retry the user asked for: the
/// send itself is the test of whether the homeserver can be reached, and
/// the SDK asks it whether the room is encrypted before anything goes in
/// plaintext. Ends the room's wait. Before the queue is released, the
/// release starts it.
pub(super) fn resume(gate: &Gate, room: &Room) {
    gate.waits.end(room.room_id(), None);
    if gate.open() {
        room.send_queue().set_enabled(true);
    }
}

/// Deletes everything the account queued, the bytes of queued files
/// included, and stops the queue for good. For a session that ended while
/// the account stays: a later session on the same stores must not send any
/// of it.
///
/// Nothing is queued or started from here on, what is being queued is waited
/// for, and an upload in flight is stopped. An event in flight cannot be
/// called back: it goes out, and nothing queued after it does.
pub(super) async fn purge(client: &Client, gate: &Gate) {
    gate.closed.store(true, Ordering::SeqCst);
    gate.changed.notify_waiters();
    let _queueing = gate.queueing.write().await;
    match client.send_queue().clear().await {
        Ok(0) => {}
        Ok(purged) => tracing::info!(purged, "emptied the send queue of an ended session"),
        Err(error) => tracing::warn!(%error, "could not empty the send queue"),
    }
}

/// Holds the queue of an account that has just started, so that a test can
/// write what an earlier run left: the start releases the queue by itself,
/// and would send it. To be called before the room is known.
#[cfg(test)]
pub(super) async fn hold_queue(active: &Active) {
    let gate = &active.queue_gate;
    gate.released().await.expect("released");
    // The release holds this until the queue is on.
    drop(gate.queueing.write().await);
    active.client.send_queue().set_enabled(false).await;
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::{OwnedUserId, UInt};

    use super::*;

    /// A send queue whose redactions cannot be read at the start is read
    /// again: until it is, search is opening and names no room; then the
    /// redaction found waiting withholds its room.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn search_waits_for_a_queue_that_could_not_be_read() {
        use matrix_sdk::ruma::{RoomId, TransactionId};
        use matrix_sdk_base::store::QueuedRequestKind;

        const HALL: &str = "!hall:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|_| None).await;
        active.search.known_for_tests().await;
        // The start's own reading of the queue is over.
        active.search.queue_told_for_tests().await;
        active
            .client
            .state_store()
            .save_send_queue_request(
                &RoomId::parse(HALL).unwrap(),
                TransactionId::new(),
                MilliSecondsSinceUnixEpoch::now(),
                QueuedRequestKind::Redaction {
                    redacts: OwnedEventId::try_from("$gone").unwrap(),
                    reason: None,
                },
                0,
            )
            .await
            .unwrap();
        active.search.targets_for_tests().queue_unknown();
        let queue = active.client.send_queue();
        queue.fail_next_reads(1);
        let mut redactions = HashMap::new();
        assert!(!queued_redactions(&active, &queue, &mut redactions).await);
        assert!(active.search.targets_for_tests().pending_rooms().is_none());
        let state = active.search_index_state_for_tests().await;
        assert_eq!(
            state.unavailable,
            Some(dirac_protocol::search::IndexUnavailable::Opening)
        );
        assert!(state.rooms.is_empty());
        // Read again, as the start does until it can.
        queue.fail_next_reads(1);
        know_queued(&active, &queue, &mut redactions).await;
        let pending = active
            .search
            .targets_for_tests()
            .pending_rooms()
            .expect("known");
        assert!(pending.contains(HALL), "the redaction waiting was missed");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An event deleted while it is being sent is redacted once it is,
    /// under a transaction of its own: its room is withheld from search
    /// from the deletion on, not only once that redaction goes out, and
    /// until the redaction was applied.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_event_deleted_while_being_sent_withholds_its_room_at_once() {
        use matrix_sdk::ruma::{RoomId, events::room::message::RoomMessageEventContent};
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        // The homeserver answers the message only when told to.
        let answer = Arc::new(AtomicBool::new(false));
        let answering = answer.clone();
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(move |received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if path.contains("/state/m.room.encryption") {
                Some((
                    404,
                    json!({ "errcode": "M_NOT_FOUND", "error": "not encrypted" }),
                ))
            } else if received.method == "PUT" && path.contains("/send/") {
                tokio::task::block_in_place(|| {
                    while !answering.load(Ordering::SeqCst) {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                });
                Some((200, json!({ "event_id": "$sent" })))
            } else if received.method == "PUT" && path.contains("/redact/") {
                Some((200, json!({ "event_id": "$redaction" })))
            } else {
                None
            }
        })
        .await;
        let room = active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active.search.queue_told_for_tests().await;
        let withheld = || {
            active
                .search
                .targets_for_tests()
                .pending_rooms()
                .is_some_and(|pending| pending.contains(HALL))
        };
        active.client.send_queue().set_enabled(true).await;
        room.send_queue().set_enabled(true);
        let handle = room
            .send_queue()
            .send(RoomMessageEventContent::text_plain("a word too many").into())
            .await
            .expect("queued");
        let mut in_flight = false;
        for _ in 0..400 {
            if log
                .lock()
                .unwrap()
                .iter()
                .any(|line| line.starts_with("PUT") && line.contains("/send/"))
            {
                in_flight = true;
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        assert!(in_flight, "the message was not sent");
        assert!(!withheld());
        // Too late to take back: it is redacted once it is sent.
        assert!(handle.abort().await.expect("deleted"));
        let mut held = false;
        for _ in 0..200 {
            if withheld() {
                held = true;
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        answer.store(true, Ordering::SeqCst);
        assert!(
            held,
            "the room stayed readable while its deleted message went out"
        );
        // The message goes out, then its redaction, which is accepted: the
        // room stays withheld until the index applied it.
        let mut redacted = false;
        for _ in 0..400 {
            if log
                .lock()
                .unwrap()
                .iter()
                .any(|line| line.starts_with("PUT") && line.contains("/redact/"))
            {
                redacted = true;
                break;
            }
            assert!(withheld(), "released before the redaction went out");
            sleep(Duration::from_millis(25)).await;
        }
        assert!(redacted, "the deleted message was not redacted");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Deletions the homeserver refuses for good leave the queue, the user is
    /// told of each, the messages are findable again, and what was queued
    /// behind them goes out; also when the queue cannot be read at first.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn refused_deletions_are_told_and_hold_nothing_back() {
        use matrix_sdk::ruma::{RoomId, events::room::message::RoomMessageEventContent};
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(|received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if path.contains("/state/m.room.encryption") {
                Some((
                    404,
                    json!({ "errcode": "M_NOT_FOUND", "error": "not encrypted" }),
                ))
            } else if received.method == "PUT" && path.contains("/redact/") {
                Some((403, json!({ "errcode": "M_FORBIDDEN", "error": "no" })))
            } else if received.method == "PUT" && path.contains("/send/") {
                Some((200, json!({ "event_id": "$sent" })))
            } else {
                None
            }
        })
        .await;
        let room = active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active.search.queue_told_for_tests().await;
        for id in ["$kept", "$kept_too"] {
            room.send_queue()
                .redact(OwnedEventId::try_from(id).unwrap(), None)
                .await
                .expect("queued");
        }
        room.send_queue()
            .send(RoomMessageEventContent::text_plain("behind it").into())
            .await
            .expect("queued");
        // The reading that follows the first refusal fails.
        active.client.send_queue().fail_next_reads(1);
        room.send_queue().set_enabled(true);
        let done = || {
            let log = log.lock().unwrap();
            let pending = active.search.targets_for_tests().pending_rooms();
            log.iter()
                .any(|line| line.starts_with("PUT") && line.contains("/send/"))
                && pending.is_some_and(|pending| !pending.contains(HALL))
        };
        for _ in 0..1_600 {
            if done() {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        let told = active.dropped.get();
        assert_eq!(told.len(), 2);
        assert!(
            told.iter()
                .all(|told| told.what == DroppedSendKind::Deletion)
        );
        assert!(told[0].id < told[1].id);
        assert_eq!(told[0].event_id.as_deref(), Some("$kept"));
        assert!(
            told.iter()
                .all(|told| told.room_id == HALL && !told.gave_up)
        );
        assert!(done(), "the refused deletion still holds something back");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A deletion that was refused without anyone hearing of it holds back a
    /// room whose queue never stopped, until the queue itself is read, as at
    /// the start and after updates were missed.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_refusal_nobody_heard_of_is_found_in_the_queue() {
        use matrix_sdk::{
            ruma::{RoomId, events::room::message::RoomMessageEventContent},
            store::QueuedRequestKind,
        };
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(|received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if path.contains("/state/m.room.encryption") {
                Some((
                    404,
                    json!({ "errcode": "M_NOT_FOUND", "error": "not encrypted" }),
                ))
            } else if received.method == "PUT" && path.contains("/send/") {
                Some((200, json!({ "event_id": "$sent" })))
            } else {
                None
            }
        })
        .await;
        let hall = RoomId::parse(HALL).unwrap();
        hold_queue(&active).await;
        let room = active.client.join_room_by_id(&hall).await.expect("joined");
        let sent = || {
            let log = log.lock().unwrap();
            log.iter()
                .any(|line| line.starts_with("PUT") && line.contains("/send/"))
        };
        // The look at the start is over.
        sleep(Duration::from_millis(500)).await;
        let refused = TransactionId::new();
        let store = active.client.state_store();
        store
            .save_send_queue_request(
                &hall,
                refused.clone(),
                MilliSecondsSinceUnixEpoch::now(),
                QueuedRequestKind::Redaction {
                    redacts: OwnedEventId::try_from("$kept").unwrap(),
                    reason: None,
                },
                0,
            )
            .await
            .expect("queued");
        let why = QueueWedgeError::GenericApiError { msg: "no".into() };
        store
            .update_send_queue_request_status(&hall, &refused, Some(why))
            .await
            .expect("refused");
        active.client.send_queue().set_enabled(true).await;
        room.send_queue().set_enabled(true);
        room.send_queue()
            .send(RoomMessageEventContent::text_plain("behind it").into())
            .await
            .expect("queued");
        sleep(Duration::from_millis(500)).await;
        assert!(!sent() && room.send_queue().is_enabled());

        let again = tokio::spawn(keep_going(active.clone()));
        for _ in 0..200 {
            if sent() {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        assert!(
            sent(),
            "the message still waits behind the refused deletion"
        );
        assert_eq!(active.dropped.get().len(), 1);
        again.abort();
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A message the homeserver refused for a while waits that long also when
    /// nobody heard of the refusal.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_refusal_nobody_heard_of_keeps_the_wait_asked_for() {
        use matrix_sdk::ruma::{RoomId, events::room::message::RoomMessageEventContent};
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if path.contains("/state/m.room.encryption") {
                Some((
                    404,
                    json!({ "errcode": "M_NOT_FOUND", "error": "not encrypted" }),
                ))
            } else if received.method == "PUT" && path.contains("/send/") {
                Some((
                    429,
                    json!({
                        "errcode": "M_LIMIT_EXCEEDED",
                        "error": "Slow down",
                        "retry_after_ms": 90_000,
                    }),
                ))
            } else {
                None
            }
        })
        .await;
        let hall = RoomId::parse(HALL).unwrap();
        let room = active.client.join_room_by_id(&hall).await.expect("joined");
        room.send_queue().set_enabled(true);
        room.send_queue()
            .send(RoomMessageEventContent::text_plain("too fast").into())
            .await
            .expect("queued");
        let waits = &active.queue_gate.waits;
        // The end of the room's next wait after the one with this ticket.
        let next_after = async |before: Option<u64>| {
            for _ in 0..400 {
                let ticket = waits.current.lock().unwrap().1.get(&hall).copied();
                if ticket != before
                    && let Some(Stopped {
                        next: Next::By { until, .. },
                        ..
                    }) = waits.of(&hall).stopped
                {
                    return (ticket, until);
                }
                sleep(Duration::from_millis(25)).await;
            }
            panic!("no wait");
        };
        let (ticket, heard) = next_after(None).await;
        let now = u64::from(MilliSecondsSinceUnixEpoch::now().0);
        assert!(heard > now + 60_000, "{heard} {now}");
        // One that starts after the refusal finds the room stopped.
        let again = tokio::spawn(keep_going(active.clone()));
        let (_, found) = next_after(ticket).await;
        assert!(found.abs_diff(heard) < 5_000, "{heard} {found}");
        again.abort();
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A deletion the homeserver always fails at holds no message back and is
    /// tried again; one that is too old by then is given up, and told.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn failing_deletions_hold_no_message_back_and_are_given_up_when_old() {
        use matrix_sdk::{
            ruma::{RoomId, events::room::message::RoomMessageEventContent},
            store::QueuedRequestKind,
        };
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(|received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if path.contains("/state/m.room.encryption") {
                Some((
                    404,
                    json!({ "errcode": "M_NOT_FOUND", "error": "not encrypted" }),
                ))
            } else if received.method == "PUT" && path.contains("/redact/") {
                Some((500, json!({ "errcode": "M_UNKNOWN", "error": "broken" })))
            } else if received.method == "PUT" && path.contains("/send/") {
                Some((200, json!({ "event_id": "$sent" })))
            } else {
                None
            }
        })
        .await;
        let hall = RoomId::parse(HALL).unwrap();
        let room = active.client.join_room_by_id(&hall).await.expect("joined");
        let days_ago = |days: u64| {
            let now = u64::from(MilliSecondsSinceUnixEpoch::now().0);
            at(now - days * 24 * 60 * 60 * 1000)
        };
        for (id, days) in [("$recent", 6), ("$old", 8)] {
            active
                .client
                .state_store()
                .save_send_queue_request(
                    &hall,
                    TransactionId::new(),
                    days_ago(days),
                    QueuedRequestKind::Redaction {
                        redacts: OwnedEventId::try_from(id).unwrap(),
                        reason: None,
                    },
                    0,
                )
                .await
                .expect("queued");
        }
        let count = |what: &str| {
            let log = log.lock().unwrap();
            log.iter()
                .filter(|line| line.starts_with("PUT") && line.contains(what))
                .count()
        };
        room.send_queue().set_enabled(true);
        for body in ["behind them", "while they wait"] {
            let sent = count("/send/");
            room.send_queue()
                .send(RoomMessageEventContent::text_plain(body).into())
                .await
                .expect("queued");
            // Each deletion is tried a few times in a row before it is left.
            for _ in 0..600 {
                if count("/send/") > sent {
                    break;
                }
                sleep(Duration::from_millis(25)).await;
            }
            assert_eq!(count("/send/"), sent + 1, "{body}: held back");
            assert_eq!(active.queue_gate.waits.of(&hall), RoomQueue::default());
        }
        for _ in 0..1_600 {
            if !active.dropped.get().is_empty() && count("/redact/") > 2 {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        let told = active.dropped.get();
        assert_eq!(told.len(), 1);
        assert_eq!(told[0].what, DroppedSendKind::Deletion);
        assert_eq!(told[0].event_id.as_deref(), Some("$old"));
        assert!(told[0].gave_up);
        assert!(count("/redact/") > 2, "the recent one is not tried again");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// What the user wrote is not sent by itself any more once it is seven
    /// days old, whatever it waited for, and nothing of it is lost: it is
    /// kept as failed until the user sends or deletes it. Only what shows no
    /// message of its own is dropped, and told.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn what_was_written_long_ago_is_kept_for_the_user() {
        use matrix_sdk::{
            ruma::{RoomId, events::room::message::RoomMessageEventContent},
            store::{QueuedRequestKind, SerializableEventContent},
        };
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(|received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if path.contains("/state/m.room.encryption") {
                Some((
                    404,
                    json!({ "errcode": "M_NOT_FOUND", "error": "not encrypted" }),
                ))
            } else if received.method == "PUT" && path.contains("/send/") {
                Some((200, json!({ "event_id": "$new" })))
            } else {
                None
            }
        })
        .await;
        let hall = RoomId::parse(HALL).unwrap();
        hold_queue(&active).await;
        let room = active.client.join_room_by_id(&hall).await.expect("joined");
        // What the account runs beside the queue drops an old deletion too.
        account.shutdown().await;
        // The test goes on with the client, which makes no request any more.
        active.client.http_client().resume_requests();
        let now = u64::from(MilliSecondsSinceUnixEpoch::now().0);
        let days_ago = |days: u64| at(now - days * 24 * 60 * 60 * 1000);
        let store = active.client.state_store();
        let text = |body: &str| {
            let mut content = RoomMessageEventContent::text_plain(body);
            if body == "edited" {
                content = content.make_replacement(
                    matrix_sdk::ruma::events::room::message::ReplacementMetadata::new(
                        OwnedEventId::try_from("$sent").unwrap(),
                        None,
                    ),
                );
            }
            QueuedRequestKind::from(SerializableEventContent::new(&content.into()).unwrap())
        };
        let generic = |msg: &str| QueueWedgeError::GenericApiError {
            msg: msg.to_owned(),
        };
        let kept = [
            ("refused", 12, Some(generic("not allowed"))),
            ("held", 11, Some(generic("the room's encryption is not on"))),
            ("signed out", 10, Some(QueueWedgeError::ExpiredAccessToken)),
            ("edited", 9, None),
            ("offline", 8, None),
        ];
        let mut queued = kept.to_vec();
        queued.push(("recent", 6, None));
        for (body, days, error) in &queued {
            let txn: OwnedTransactionId = (*body).into();
            store
                .save_send_queue_request(&hall, txn.clone(), days_ago(*days), text(body), 0)
                .await
                .expect("queued");
            if error.is_some() {
                store
                    .update_send_queue_request_status(&hall, &txn, error.clone())
                    .await
                    .expect("marked");
            }
        }
        store
            .save_send_queue_request(
                &hall,
                TransactionId::new(),
                days_ago(8),
                QueuedRequestKind::Redaction {
                    redacts: OwnedEventId::try_from("$unwanted").unwrap(),
                    reason: None,
                },
                0,
            )
            .await
            .expect("queued");

        let queued = prepare(&active.client).await;
        let held = queued.held_by[&hall]
            .iter()
            .map(|(message, since, _)| (message.as_str(), *since))
            .collect::<Vec<_>>();
        let expected = kept.each_ref().map(|(body, days, _)| match *body {
            // It may go before what was queued earlier.
            "edited" => (*body, 0),
            _ => (*body, u64::from(days_ago(*days).0)),
        });
        assert_eq!(held, expected);
        assert_eq!(queued.edits.len(), 1, "the edit is still known");
        assert_eq!(queued.dropped.len(), 1, "the deletion is told");

        active.client.send_queue().set_enabled(true).await;
        room.send_queue().set_enabled(true);
        let sent = || {
            let log = log.lock().unwrap();
            log.iter()
                .filter(|line| line.starts_with("PUT") && line.contains("/send/"))
                .count()
        };
        sleep(Duration::from_secs(1)).await;
        assert_eq!(sent(), 0, "sent without the user");
        let (echoes, _) = room.send_queue().subscribe().await.expect("read");
        assert_eq!(echoes.len(), kept.len() + 1);
        for echo in &echoes {
            let LocalEchoContent::Event { send_error, .. } = &echo.content else {
                panic!("{:?}", echo.transaction_id);
            };
            let shown = send_error.clone().and_then(|error| {
                failure(
                    &matrix_sdk::Error::SendQueueWedgeError(Box::new(error)),
                    false,
                )
            });
            let expected = match echo.transaction_id.as_str() {
                "recent" => None,
                "refused" => Some(SendFailure::Other),
                _ => Some(SendFailure::TooOld),
            };
            assert_eq!(shown, expected, "{}", echo.transaction_id);
        }
        for echo in &echoes[..kept.len()] {
            send_handle(echo).unwedge().await.expect("tried again");
        }
        for _ in 0..400 {
            if sent() == echoes.len() {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(sent(), echoes.len(), "the user's Retry sends them");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Nothing that waits for a message or a file from long ago makes it go
    /// by itself: neither an edit made while it was being sent, nor the end
    /// of its upload.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn what_waits_for_an_old_message_does_not_send_it() {
        use matrix_sdk::{
            ruma::{RoomId, events::room::message::RoomMessageEventContent},
            store::{ChildTransactionId, SentRequestKey, SerializableEventContent},
        };
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(|received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if path.contains("/state/m.room.encryption") {
                Some((
                    404,
                    json!({ "errcode": "M_NOT_FOUND", "error": "not encrypted" }),
                ))
            } else if received.method == "PUT" && path.contains("/send/") {
                let id = path.rsplit('/').next().unwrap();
                Some((200, json!({ "event_id": format!("${id}") })))
            } else if path.ends_with("/event/$message") {
                let original = json!({
                    "type": "m.room.message",
                    "event_id": "$message",
                    "room_id": HALL,
                    "sender": "@me:example.org",
                    "origin_server_ts": 1,
                    "content": { "msgtype": "m.text", "body": "first" },
                });
                Some((200, original))
            } else {
                None
            }
        })
        .await;
        let hall = RoomId::parse(HALL).unwrap();
        hold_queue(&active).await;
        let room = active.client.join_room_by_id(&hall).await.expect("joined");
        let now = u64::from(MilliSecondsSinceUnixEpoch::now().0);
        let old = at(now - 8 * 24 * 60 * 60 * 1000);
        let store = active.client.state_store();
        let text = |body: &str| {
            SerializableEventContent::new(&RoomMessageEventContent::text_plain(body).into())
                .unwrap()
        };
        let (message, upload): (OwnedTransactionId, OwnedTransactionId) =
            ("message".into(), "upload".into());
        store
            .save_send_queue_request(&hall, message.clone(), old, text("first").into(), 0)
            .await
            .expect("queued");
        store
            .save_dependent_queued_request(
                &hall,
                &message,
                ChildTransactionId::new(),
                old,
                DependentQueuedRequestKind::EditEvent {
                    new_content: text("second"),
                    extra_content: None,
                },
            )
            .await
            .expect("queued");
        // A file whose upload ended just before the app did.
        let file = ChildTransactionId::from(OwnedTransactionId::from("file"));
        let local = json!({
            "msgtype": "m.file",
            "body": "old.txt",
            "url": "mxc://send-queue.localhost/upload",
        });
        store
            .save_dependent_queued_request(
                &hall,
                &upload,
                file,
                old,
                DependentQueuedRequestKind::FinishUpload {
                    local_echo: serde_json::from_value(local).unwrap(),
                    file_upload: upload.clone(),
                    thumbnail_info: None,
                    extra_content: None,
                },
            )
            .await
            .expect("queued");
        let uploaded = json!({ "Media": {
            "file": { "url": "mxc://example.org/uploaded" },
            "thumbnail": null,
        } });
        let uploaded: SentRequestKey = serde_json::from_value(uploaded).unwrap();
        store
            .mark_dependent_queued_requests_as_ready(&hall, &upload, uploaded)
            .await
            .expect("marked");

        drop((room, active));
        let (account, active) = crate::account::auth::tests::restarted(account, &dir).await;
        // What the timelines show of them from the start on.
        let kept = |id: &str| active.timelines.sent_content(id).expect("kept");
        assert_eq!(kept("message")["body"], "second");
        assert_eq!(kept("file")["url"], "mxc://example.org/uploaded");
        active.queue_gate.released().await.expect("released");
        let room = active.client.get_room(&hall).expect("joined");
        let sent = || {
            let log = log.lock().unwrap();
            log.iter()
                .filter(|line| line.starts_with("PUT") && line.contains("/send/"))
                .count()
        };
        sleep(Duration::from_secs(1)).await;
        assert_eq!(sent(), 0, "sent without the user");
        let (echoes, _) = room.send_queue().subscribe().await.expect("read");
        assert_eq!(echoes.len(), 2);
        let shown = |id: &str| {
            let echo = (echoes.iter()).find(|echo| echo.transaction_id == *id);
            echo_content(echo.expect("shown")).unwrap()
        };
        assert_eq!(shown("message")["body"], "second");
        assert_eq!(shown("file")["url"], "mxc://example.org/uploaded");
        for echo in &echoes {
            send_handle(echo).unwedge().await.expect("tried again");
        }
        // The message, its edit and the file.
        for _ in 0..400 {
            if sent() == 3 {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(
            sent(),
            3,
            "the user's Retry sends them: {:?}",
            log.lock().unwrap()
        );
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Of several things dropped at the same moment, the user is told of each.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn all_that_is_dropped_at_once_is_told() {
        const AT_ONCE: usize = 8;
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|_| None).await;
        for _ in 0..200 {
            let together = std::sync::Barrier::new(AT_ONCE);
            std::thread::scope(|scope| {
                for _ in 0..AT_ONCE {
                    scope.spawn(|| {
                        let lost = Lost {
                            what: DroppedSendKind::PinnedRooms,
                            room_id: "!hall:example.org".try_into().unwrap(),
                            event_id: None,
                            gave_up: false,
                            identity_replaced: false,
                        };
                        together.wait();
                        tell_dropped(&active, lost);
                    });
                }
            });
            let told = active.dropped.take();
            assert_eq!(told.len(), AT_ONCE);
            assert!(told.is_sorted_by(|one, next| one.id < next.id));
        }
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn at(ms: u64) -> MilliSecondsSinceUnixEpoch {
        MilliSecondsSinceUnixEpoch(UInt::new(ms).unwrap())
    }

    #[test]
    fn requests_go_stale_after_seven_days() {
        let day = 24 * 60 * 60 * 1000;
        let now = at(100 * day);
        assert!(!stale(at(100 * day), now));
        assert!(!stale(at(93 * day), now));
        assert!(stale(at(93 * day - 1), now));
        // A clock that went back never makes a request stale.
        assert!(!stale(at(101 * day), now));
    }

    #[tokio::test]
    async fn a_direct_upload_waits_for_a_response_after_being_offline() {
        let gate = Arc::new(Gate::default());
        gate.caught_up().await.expect("never offline");
        let wait = |gate: &Arc<Gate>| {
            let gate = gate.clone();
            tokio::spawn(async move { gate.caught_up().await })
        };

        gate.fall_behind();
        let waiter = wait(&gate);
        sleep(Duration::from_millis(50)).await;
        assert!(!waiter.is_finished(), "offline since the last response");
        // Losing the homeserver again before a response changes nothing.
        gate.fall_behind();
        sleep(Duration::from_millis(20)).await;
        assert!(!waiter.is_finished());

        gate.catch_up();
        tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .expect("a response wakes the upload")
            .unwrap()
            .expect("a response came");
        gate.caught_up().await.expect("caught up");

        // The session ending wakes whoever waits.
        gate.fall_behind();
        let waiter = wait(&gate);
        tokio::task::yield_now().await;
        gate.closed.store(true, Ordering::SeqCst);
        gate.changed.notify_waiters();
        let ended = tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .expect("the end wakes the upload")
            .unwrap();
        assert_eq!(ended.unwrap_err().code, ErrorCode::Cancelled);
    }

    fn room() -> OwnedRoomId {
        OwnedRoomId::try_from("!room:example.org").unwrap()
    }

    /// A stop by the homeserver's rate limit, of a message `m1`.
    fn refused() -> Cause {
        Cause {
            message: Some("m1".into()),
            reason: SendWaitReason::Refused,
            failure: None,
        }
    }

    /// When the room goes on, and whether it waits for the homeserver.
    fn until(rooms: &HashMap<OwnedRoomId, RoomQueue>) -> Option<(u64, bool)> {
        match rooms.get(&room())?.stopped.as_ref()?.next {
            Next::Now => None,
            Next::By {
                until,
                for_homeserver,
            } => Some((until, for_homeserver)),
        }
    }

    /// Whether the room tries again now what stopped it.
    fn trying(gate: &Gate) -> bool {
        let queue = gate.waits.of(&room());
        queue
            .stopped
            .is_some_and(|stopped| stopped.next == Next::Now)
    }

    fn failed(error: matrix_sdk::Error, is_recoverable: bool) -> EventSendState {
        EventSendState::SendingFailed {
            error: Arc::new(error),
            is_recoverable,
        }
    }

    /// What the message `id` shows, sent at 7.
    fn shows(waits: &Waits, id: &str, state: &EventSendState) -> SendState {
        let id: OwnedTransactionId = id.into();
        shown_state(state, 7, Some(&id), &waits.of(&room()))
    }

    const QUEUED: EventSendState = EventSendState::NotSentYet { progress: None };

    fn waits_for(state: &SendState, expected: &SendWaitReason) -> bool {
        matches!(state, SendState::Waiting { since: 7, reason, .. } if reason == expected)
    }

    fn retries_after(state: &SendState, expected: &SendWaitReason) -> bool {
        matches!(state, SendState::Retrying { since: 7, reason } if reason == expected)
    }

    /// The SDK's timeline and the room's queue tell of a failure, and of the
    /// attempt after it, at different moments, and a timeline opened since
    /// knows of no failure. Whichever is ahead, no step reads as failed.
    #[test]
    fn a_message_tried_again_never_shows_as_failed() {
        use SendWaitReason::{EncryptionCheck, NoConnection, Refused, Unknown};
        let waits = Waits::default();
        let error = || {
            failed(
                matrix_sdk::Error::EncryptionHeld(EncryptionHold::Checking),
                true,
            )
        };
        let sent = EventSendState::Sent {
            event_id: OwnedEventId::try_from("$sent").unwrap(),
        };
        assert_eq!(
            shows(&waits, "m1", &QUEUED),
            SendState::Pending {
                since: 7,
                progress: None
            }
        );
        // The timeline is ahead of the queue.
        assert!(retries_after(
            &shows(&waits, "m1", &error()),
            &EncryptionCheck
        ));
        for reason in [Refused, NoConnection, Refused] {
            let cause = Cause {
                reason: reason.clone(),
                ..refused()
            };
            let ticket = waits.start(&room(), true, Some(cause), Duration::from_secs(5));
            // The queue is ahead of the timeline, then not.
            assert!(waits_for(&shows(&waits, "m1", &QUEUED), &reason));
            assert!(waits_for(&shows(&waits, "m1", &error()), &reason));
            // So does what is queued behind it.
            assert!(waits_for(&shows(&waits, "m2", &QUEUED), &reason));
            assert!(waits.for_homeserver(&room(), ticket, SYNC_WAIT));
            assert!(matches!(
                shows(&waits, "m1", &error()),
                SendState::Waiting {
                    for_homeserver: true,
                    until: Some(_),
                    ..
                }
            ));
            // The next attempt is on its way: the timeline still says that
            // the last one failed.
            assert!(waits.end(&room(), Some(ticket)));
            assert!(retries_after(&shows(&waits, "m1", &error()), &reason));
            assert!(retries_after(&shows(&waits, "m1", &QUEUED), &reason));
        }
        // It went out, which the queue says first, or the timeline.
        assert_eq!(shows(&waits, "m1", &sent), SendState::Sent);
        waits.went_out(&room());
        assert!(retries_after(
            &shows(&waits, "m1", &error()),
            &EncryptionCheck
        ));
        assert_eq!(shows(&waits, "m1", &sent), SendState::Sent);
        assert!(waits.follow().borrow().is_empty(), "nothing left shown");
        // A stop whose notice was missed.
        waits.start(&room(), true, None, Duration::from_secs(5));
        assert!(waits_for(&shows(&waits, "m1", &error()), &Unknown));
    }

    /// Held for somebody's identity: it says for whom, also when it is read
    /// from the queue after a restart, holds back what comes after it, and is
    /// never dropped, whatever it is.
    #[test]
    fn a_message_for_a_replaced_identity_waits_for_the_user() {
        let replaced = || QueueWedgeError::IdentityViolations {
            users: vec![matrix_sdk::ruma::owned_user_id!("@dov:example.org")],
        };
        let error = || matrix_sdk::Error::SendQueueWedgeError(Box::new(replaced()));
        assert_eq!(
            failure(&error(), false),
            Some(SendFailure::IdentityReplaced {
                user_ids: vec!["@dov:example.org".to_owned()]
            })
        );
        assert!(waits_for_user(Some(&replaced())));
        // But for what shows no message to say so.
        assert!(!waits_unseen(Some(&replaced())));
        assert!(waits_unseen(Some(&QueueWedgeError::ExpiredAccessToken)));
        assert!(waits_for_identity(&error()));
        assert!(holds_room(&replaced()));
        let waits = Waits::default();
        waits.hold(&room(), "m1".into(), failure(&error(), false));
        assert!(matches!(
            shows(&waits, "m1", &failed(error(), false)),
            SendState::Failed {
                reason: SendFailure::IdentityReplaced { .. },
                ..
            }
        ));
        // It stands above what it holds back, with its time as the queue has it.
        waits.hold_only(HeldByRoom::from([(
            room(),
            vec![("m1".into(), 1, stored_reason(&replaced()))],
        )]));
        assert!(waits_for(
            &shows(&waits, "m2", &QUEUED),
            &SendWaitReason::Earlier
        ));
    }

    /// An edit held for somebody's identity shows on the message it edits,
    /// which may be out of sight: the next message asks the user the same.
    #[test]
    fn a_message_behind_an_edit_for_a_replaced_identity_can_be_answered() {
        let edit = |id: &str, user: &str| {
            let users = vec![OwnedUserId::try_from(user).unwrap()];
            let error = QueueWedgeError::IdentityViolations { users };
            (id.into(), 0, stored_reason(&error))
        };
        let waits = Waits::default();
        let mut held = vec![
            edit("e1", "@dov:example.org"),
            edit("e2", "@cleo:example.org"),
        ];
        waits.hold_only(HeldByRoom::from([(room(), held.clone())]));
        assert!(matches!(
            shows(&waits, "m2", &QUEUED),
            SendState::Failed {
                reason: SendFailure::IdentityReplaced { user_ids },
                ..
            } if user_ids == ["@dov:example.org", "@cleo:example.org"]
        ));
        // Behind something else as well, the answer would not send it.
        held.push(("m1".into(), 1, None));
        waits.hold_only(HeldByRoom::from([(room(), held)]));
        assert!(waits_for(
            &shows(&waits, "m2", &QUEUED),
            &SendWaitReason::Earlier
        ));
    }

    #[test]
    fn a_message_given_up_on_shows_why_and_holds_back_the_next() {
        let waits = Waits::default();
        let gone = || {
            failed(
                matrix_sdk::Error::SendQueueWedgeError(Box::new(
                    QueueWedgeError::MissingMediaContent,
                )),
                false,
            )
        };
        let given_up = |state: &SendState| {
            matches!(
                state,
                SendState::Failed {
                    reason: SendFailure::FileMissing,
                    ..
                }
            )
        };
        assert!(given_up(&shows(&waits, "m1", &gone())), "at once");
        waits.hold(&room(), "m1".into(), None);
        assert!(given_up(&shows(&waits, "m1", &gone())));
        assert!(waits_for(
            &shows(&waits, "m2", &QUEUED),
            &SendWaitReason::Earlier
        ));
        // Tried again for the user: neither is failed anymore.
        waits.let_go(&room(), "m1".into(), false);
        for id in ["m1", "m2"] {
            assert!(matches!(
                shows(&waits, id, &QUEUED),
                SendState::Pending { .. }
            ));
        }
    }

    /// Each of several that failed needs the user, and holds back what was
    /// queued after it.
    #[test]
    fn several_messages_given_up_on_hold_back_what_came_after_each() {
        let waits = Waits::default();
        let held = |messages: &[(&str, u64)]| {
            let messages = messages
                .iter()
                .map(|(id, since)| ((*id).into(), *since, None));
            HeldByRoom::from([(room(), messages.collect())])
        };
        let is_held = || waits_for(&shows(&waits, "m3", &QUEUED), &SendWaitReason::Earlier);
        waits.hold(&room(), "m1".into(), Some(SendFailure::Forbidden));
        waits.hold_only(held(&[("m1", 5), ("m2", 6), ("m4", 8)]));
        assert!(is_held());
        waits.let_go(&room(), "m1".into(), false);
        waits.went_out(&room());
        assert!(is_held(), "the second one still does");
        waits.let_go(&room(), "m2".into(), true);
        assert!(!is_held(), "what failed after it holds nothing back");
        assert!(waits.held_by(&room(), "m4".into()));
        waits.hold_only(HeldByRoom::new());
        assert!(waits.follow().borrow().is_empty(), "nothing left shown");
    }

    /// The first of what was taken over was deleted, and the notice of it was
    /// missed: once the queue is read, the next one is the first.
    #[test]
    fn one_deleted_without_a_notice_is_not_waited_for() {
        let waits = Waits::default();
        let held = |messages: &[&str]| {
            let messages = messages.iter().map(|id| ((*id).into(), 5, None));
            HeldByRoom::from([(room(), messages.collect())])
        };
        let state = || {
            let error = Box::new(super::super::unsent::taken_over());
            failed(matrix_sdk::Error::SendQueueWedgeError(error), false)
        };
        waits.hold_only(held(&["m1", "m2", "m3"]));
        waits.arrange(&room(), ["m1", "m2", "m3"].map(Into::into).to_vec());
        let waiting = |id: &str| waits_for(&shows(&waits, id, &state()), &SendWaitReason::Earlier);
        assert_eq!(["m1", "m2", "m3"].map(waiting), [false, true, true]);
        waits.hold_only(held(&["m2", "m3"]));
        assert_eq!(["m2", "m3"].map(waiting), [false, true]);
        assert_eq!(waits.behind(&room(), "m2".into()), ["m3"]);
    }

    /// A timeline opened after the failure has only the queue's record of it,
    /// which does not say what the homeserver answered.
    #[test]
    fn a_refused_message_keeps_its_reason_in_a_timeline_opened_since() {
        let waits = Waits::default();
        let recorded = failed(
            matrix_sdk::Error::SendQueueWedgeError(Box::new(QueueWedgeError::GenericApiError {
                msg: "refused".to_owned(),
            })),
            false,
        );
        let why = |waits: &Waits| match shows(waits, "m1", &recorded) {
            SendState::Failed { reason, .. } => reason,
            state => panic!("{state:?}"),
        };
        waits.hold(&room(), "m1".into(), None);
        assert_eq!(why(&waits), SendFailure::Other);
        waits.hold(&room(), "m1".into(), Some(SendFailure::Forbidden));
        assert_eq!(why(&waits), SendFailure::Forbidden);
        // Found again in the queue.
        waits.hold(&room(), "m1".into(), None);
        assert_eq!(why(&waits), SendFailure::Forbidden);
    }

    #[test]
    fn canceling_what_stopped_the_queue_leaves_the_others_waiting() {
        let waits = Waits::default();
        let ticket = waits.start(&room(), true, Some(refused()), Duration::from_secs(5));
        waits.let_go(&room(), "m1".into(), true);
        assert!(waits_for(
            &shows(&waits, "m2", &QUEUED),
            &SendWaitReason::Refused
        ));
        // Its first attempt, so nothing to say of an earlier one.
        assert!(waits.end(&room(), Some(ticket)));
        assert!(matches!(
            shows(&waits, "m2", &QUEUED),
            SendState::Pending { .. }
        ));
    }

    #[test]
    fn a_message_held_for_encryption_says_why() {
        use matrix_sdk::Error::{EncryptionHeld, SendQueueWedgeError};
        let kept = |hold| SendQueueWedgeError(Box::new(QueueWedgeError::EncryptionHeld { hold }));
        // Tried again by itself, also as an older version kept it.
        for (hold, reason) in [
            (EncryptionHold::Storage, SendWaitReason::Storage),
            (EncryptionHold::Checking, SendWaitReason::EncryptionCheck),
            (EncryptionHold::Waiting, SendWaitReason::Encryption),
        ] {
            assert!(hold.is_recoverable());
            for error in [EncryptionHeld(hold), kept(hold)] {
                assert_eq!(failure(&error, true), None);
                assert_eq!(failure(&error, false), None);
                assert_eq!(wait_reason(&error), reason);
            }
        }
        // These need the user, whether or not they are tried again.
        for (hold, shown) in [
            (EncryptionHold::Refused, SendFailure::EncryptionRefused),
            (EncryptionHold::Reattach, SendFailure::Reattach),
        ] {
            assert_eq!(failure(&EncryptionHeld(hold), true), Some(shown.clone()));
            assert_eq!(failure(&kept(hold), false), Some(shown));
        }
        let other = SendQueueWedgeError(Box::new(QueueWedgeError::GenericApiError {
            msg: "no".to_owned(),
        }));
        assert_eq!(failure(&other, false), Some(SendFailure::Other));
        // An administrator's word is waited for: the message says so while
        // the queue tries again, and those behind it only wait.
        let waits = Waits::default();
        let cause = Cause::of("m1".into(), &EncryptionHeld(EncryptionHold::Refused));
        waits.start(&room(), true, Some(cause), Duration::from_secs(5));
        assert!(matches!(
            shows(&waits, "m1", &QUEUED),
            SendState::Failed {
                reason: SendFailure::EncryptionRefused,
                ..
            }
        ));
        assert!(waits_for(
            &shows(&waits, "m2", &QUEUED),
            &SendWaitReason::Earlier
        ));
    }

    #[tokio::test]
    async fn a_stopped_queue_waits_for_a_response_after_being_offline() {
        let gate = Arc::new(Gate::default());
        let restart = |gate: &Arc<Gate>| {
            let gate = gate.clone();
            tokio::spawn(async move {
                let pause = Duration::from_millis(10);
                let ticket = gate.waits.start(&room(), true, Some(refused()), pause);
                may_restart(
                    &gate,
                    &room(),
                    ticket,
                    pause,
                    std::future::pending(),
                    Duration::from_secs(10),
                )
                .await
            })
        };
        // Not released yet: the release starts the queue.
        assert!(restart(&gate).await.unwrap().is_none());
        gate.released.store(true, Ordering::SeqCst);
        assert_eq!(
            restart(&gate).await.unwrap(),
            Some(Restart::Due),
            "never offline"
        );
        assert!(trying(&gate), "tried now, not forgotten");

        gate.fall_behind();
        let mut follow = gate.waits.follow();
        let waiter = restart(&gate);
        // After its pause, it waits for a response from the homeserver, and
        // shows that.
        follow
            .wait_for(|rooms| until(rooms).is_some_and(|(_, for_homeserver)| for_homeserver))
            .await
            .unwrap();
        assert!(!waiter.is_finished(), "offline since the last response");
        gate.catch_up();
        let restarted = tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .expect("a response lets the queue start")
            .unwrap();
        assert_eq!(restarted, Some(Restart::Due));
        assert!(trying(&gate));
    }

    #[tokio::test]
    async fn a_stopped_queue_tries_again_when_sync_does_not_answer_in_time() {
        let gate = Arc::new(Gate::default());
        gate.released.store(true, Ordering::SeqCst);
        gate.fall_behind();
        let mut follow = gate.waits.follow();
        let started = std::time::Instant::now();
        let waiter = {
            let gate = gate.clone();
            tokio::spawn(async move {
                let pause = Duration::from_millis(50);
                let ticket = gate.waits.start(&room(), true, Some(refused()), pause);
                may_restart(
                    &gate,
                    &room(),
                    ticket,
                    pause,
                    std::future::pending(),
                    Duration::from_millis(300),
                )
                .await
            })
        };
        // First the pause, then the wait for sync, each shown with its end.
        let pause = follow
            .wait_for(|rooms| until(rooms).is_some())
            .await
            .unwrap()
            .clone();
        let (pause_ends, for_homeserver) = until(&pause).unwrap();
        assert!(!for_homeserver);
        let for_sync = follow
            .wait_for(|rooms| until(rooms).is_some_and(|(_, for_homeserver)| for_homeserver))
            .await
            .unwrap()
            .clone();
        assert!(until(&for_sync).unwrap().0 >= pause_ends);
        let restarted = tokio::time::timeout(Duration::from_secs(5), waiter)
            .await
            .expect("the wait for sync has an end")
            .unwrap();
        assert!(
            restarted.is_some(),
            "without a response, the send itself is the test"
        );
        assert!(started.elapsed() >= Duration::from_millis(350));
        assert!(trying(&gate));
        assert!(
            gate.behind.load(Ordering::SeqCst),
            "sync has still not answered"
        );

        // So does a file uploaded straight away.
        let started = std::time::Instant::now();
        gate.caught_up_within(Duration::from_millis(100))
            .await
            .expect("not ended");
        assert!(started.elapsed() >= Duration::from_millis(100));
    }

    #[tokio::test]
    async fn a_queue_the_network_stopped_goes_on_once_the_homeserver_is_heard_of() {
        let gate = Gate::default();
        gate.released.store(true, Ordering::SeqCst);
        let pause = Duration::from_secs(60);
        let ticket = gate.waits.start(&room(), true, Some(refused()), pause);
        let started = std::time::Instant::now();
        let heard = sleep(Duration::from_millis(100));
        assert_eq!(
            may_restart(&gate, &room(), ticket, pause, heard, SYNC_WAIT).await,
            Some(Restart::Sooner)
        );
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(trying(&gate));
    }

    #[test]
    fn a_connection_that_flaps_does_not_have_a_message_sent_over_and_over() {
        let ago = |seconds, times| Sooner {
            last: Instant::now() - Duration::from_secs(seconds),
            times,
        };
        assert!(!Sooner::again(None).may(1));
        assert!(!ago(14, 1).may(1));
        assert!(ago(15, 1).may(1));
        assert!(!ago(29, 2).may(1));
        assert!(ago(30, 2).may(1));
        assert!(!ago(119, 40).may(1));
        assert!(ago(120, 40).may(1), "still soon on a long flight");
        // Where a request is sent once: three in a row, then the same.
        assert!(Sooner::again(None).may(3));
        assert!(ago(0, 2).may(3));
        assert!(!ago(14, 3).may(3));
        assert!(ago(15, 3).may(3));
        assert!(!ago(29, 4).may(3));
        assert!(ago(30, 4).may(3));
        assert_eq!(Sooner::again(Some(ago(20, 1))).times, 2);
    }

    #[tokio::test]
    async fn a_retry_ends_the_wait_it_replaces() {
        let gate = Arc::new(Gate::default());
        gate.released.store(true, Ordering::SeqCst);
        gate.fall_behind();
        let waiter = {
            let gate = gate.clone();
            tokio::spawn(async move {
                let pause = Duration::from_millis(50);
                let ticket = gate.waits.start(&room(), true, Some(refused()), pause);
                may_restart(
                    &gate,
                    &room(),
                    ticket,
                    pause,
                    std::future::pending(),
                    Duration::from_secs(10),
                )
                .await
            })
        };
        let mut follow = gate.waits.follow();
        follow
            .wait_for(|rooms| until(rooms).is_some())
            .await
            .unwrap();
        // What `resume` does before it starts the queue.
        assert!(gate.waits.end(&room(), None));
        assert!(trying(&gate), "tried now, for the user");
        gate.catch_up();
        let restarted = tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .unwrap()
            .unwrap();
        assert!(
            restarted.is_none(),
            "the replaced wait starts nothing: the retry did"
        );
        assert!(trying(&gate), "nor changes what is shown");
    }

    #[test]
    fn the_pause_grows_and_stops_growing() {
        assert_eq!(pause(0), Duration::from_secs(5));
        assert_eq!(pause(1), Duration::from_secs(10));
        assert_eq!(pause(3), Duration::from_secs(60));
        assert_eq!(pause(u32::MAX), Duration::from_secs(60));
    }

    const STOPPING_HALL: &str = "!hall:example.org";

    /// How the homeserver of a test answers a message.
    #[derive(Clone, Copy, PartialEq)]
    enum Answers {
        /// Not before this changes.
        Later,
        Now,
    }

    /// An account in a room whose queue runs, for the tests of its stop, with
    /// what says how its messages are answered.
    async fn about_to_stop() -> (
        crate::account::AccountBackend,
        Arc<Active>,
        std::path::PathBuf,
        Arc<std::sync::Mutex<Vec<String>>>,
        Arc<watch::Sender<Answers>>,
    ) {
        use serde_json::json;

        let answers = Arc::new(watch::Sender::new(Answers::Now));
        let how = answers.clone();
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(move |received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": STOPPING_HALL })))
            } else if path.contains("/state/m.room.encryption") {
                Some((
                    404,
                    json!({ "errcode": "M_NOT_FOUND", "error": "not encrypted" }),
                ))
            } else if received.method == "PUT" && path.contains("/send/") {
                // Not for good: a test that failed is to end.
                let given_up = Instant::now() + Duration::from_secs(30);
                tokio::task::block_in_place(|| {
                    while *how.borrow() == Answers::Later && Instant::now() < given_up {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                });
                Some((200, json!({ "event_id": "$sent" })))
            } else {
                None
            }
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(STOPPING_HALL).unwrap())
            .await
            .expect("joined");
        active.queue_gate.released().await.expect("released");
        (account, active, dir, log, answers)
    }

    /// Stops the account, and says how long that took. Nothing uses its stores
    /// any more then. Only a write that the disk keeps for longer than a stop
    /// waits may still be there (a busy machine's stands still for seconds at
    /// times): it was waited for, and ends with the disk's answer.
    async fn stop_for_good(
        account: &crate::account::AccountBackend,
        active: Arc<Active>,
    ) -> Duration {
        let weak = active.client.downgrade();
        drop(active);
        let started = Instant::now();
        account.shutdown().await;
        let took = started.elapsed();
        if weak.strong_count() > 0 {
            assert!(
                took >= crate::account::LET_GO_PATIENCE,
                "not waited for what uses the stores: it took {took:?}"
            );
            tokio::time::timeout(Duration::from_secs(20), async {
                while weak.strong_count() > 0 {
                    sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .expect("something still uses the stores");
        }
        took
    }

    /// Hands a message over as a page does, under an ID of its own.
    fn hand_over(
        account: &crate::account::AccountBackend,
        txn_id: &str,
    ) -> tokio::sync::oneshot::Receiver<Option<BackendError>> {
        let (tell, told) = tokio::sync::oneshot::channel();
        let tell = std::sync::Mutex::new(Some(tell));
        let conn = crate::Connection::new(Arc::new(move |down| {
            if let dirac_protocol::Down::Res { id: 1, error, .. } = down
                && let Some(tell) = tell.lock().unwrap().take()
            {
                let _ = tell.send(error);
            }
        }));
        account.request(
            &conn,
            1,
            dirac_protocol::Request::TimelineSend(dirac_protocol::timeline::SendParams {
                room_id: STOPPING_HALL.to_owned(),
                focus: dirac_protocol::timeline::Focus::Live,
                show_hidden: false,
                content: serde_json::json!({ "msgtype": "m.text", "body": "on the way" }),
                event_type: None,
                reply_to: None,
                txn_id: Some(txn_id.to_owned()),
            }),
            None,
            None,
        );
        told
    }

    /// The transaction IDs of the messages that reached the homeserver.
    fn reached(log: &std::sync::Mutex<Vec<String>>) -> Vec<String> {
        let log = log.lock().unwrap();
        log.iter()
            .filter(|line| line.starts_with("PUT") && line.contains("/send/"))
            .map(|line| line.rsplit('/').next().unwrap().to_owned())
            .collect()
    }

    async fn until_reached(log: &std::sync::Mutex<Vec<String>>, count: usize) {
        for _ in 0..800 {
            if reached(log).len() >= count {
                return;
            }
            sleep(Duration::from_millis(25)).await;
        }
        panic!("not sent: {:?}", log.lock().unwrap());
    }

    async fn queued(active: &Active) -> usize {
        let room_id = RoomId::parse(STOPPING_HALL).unwrap();
        let store = active.client.state_store();
        store
            .load_send_queue_requests(&room_id)
            .await
            .unwrap()
            .len()
    }

    async fn until_empty(active: &Active) {
        for _ in 0..800 {
            if queued(active).await == 0 {
                return;
            }
            sleep(Duration::from_millis(25)).await;
        }
        panic!("the message is still queued");
    }

    /// An account that stops lets a message being handed over get into the
    /// queue, and sends it no more: the next run does, once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn stopping_waits_for_a_message_being_queued() {
        let (account, active, dir, log, _answers) = about_to_stop().await;
        let holding = active.clone();
        let (held, is_held) = tokio::sync::oneshot::channel();
        let hold = tokio::spawn(async move {
            let _queueing = holding.queue_gate.queueing.write().await;
            held.send(()).unwrap();
            sleep(Duration::from_millis(400)).await;
        });
        is_held.await.unwrap();
        drop(active);
        let mut told = hand_over(&account, "handed-over");
        account.shutdown().await;
        assert!(
            matches!(told.try_recv(), Ok(None)),
            "the account stopped before the message was queued"
        );
        hold.await.unwrap();
        assert_eq!(reached(&log), [""; 0], "sent by the account that stopped");

        let (account, active) = crate::account::auth::tests::restarted(account, &dir).await;
        until_reached(&log, 1).await;
        until_empty(&active).await;
        assert_eq!(reached(&log), ["handed-over"]);
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A message that does not get into the queue in time does not keep the
    /// account from stopping, and gets in no more afterwards: the page hands
    /// it to the next run under the same ID, and it goes out once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_message_that_hangs_does_not_keep_the_account_from_stopping() {
        let (account, active, dir, log, _answers) = about_to_stop().await;
        let queueing = active.queue_gate.queueing.write().await;
        let mut told = hand_over(&account, "hangs");
        // On its way to the queue.
        sleep(Duration::from_millis(200)).await;
        let started = Instant::now();
        account.shutdown().await;
        assert!(
            started.elapsed() < Duration::from_secs(15),
            "it took {:?}",
            started.elapsed()
        );
        assert!(
            matches!(told.try_recv(), Ok(Some(_))),
            "the message was still being handed over"
        );
        drop(queueing);
        sleep(Duration::from_millis(300)).await;
        assert_eq!(queued(&active).await, 0, "queued by the stopped account");
        drop(active);

        let (account, active) = crate::account::auth::tests::restarted(account, &dir).await;
        assert!(hand_over(&account, "hangs").await.unwrap().is_none());
        until_reached(&log, 1).await;
        until_empty(&active).await;
        assert_eq!(reached(&log), ["hangs"]);
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An account that stops takes in the answer to the message on its way:
    /// the next run does not send it again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn stopping_takes_in_the_answer_to_a_message_on_its_way() {
        let (account, active, dir, log, answers) = about_to_stop().await;
        answers.send_replace(Answers::Later);
        assert!(hand_over(&account, "answered").await.unwrap().is_none());
        until_reached(&log, 1).await;
        drop(active);
        let later = tokio::spawn(async move {
            sleep(Duration::from_millis(400)).await;
            answers.send_replace(Answers::Now);
        });
        let (account, active) = crate::account::auth::tests::restarted(account, &dir).await;
        later.await.unwrap();
        active.queue_gate.released().await.expect("released");
        assert_eq!(queued(&active).await, 0, "the answer was not taken in");
        sleep(Duration::from_millis(500)).await;
        assert_eq!(reached(&log), ["answered"]);
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A message whose answer does not come does not keep the account from
    /// stopping: it stays queued, and the next run sends it again under the
    /// same ID, which the homeserver takes once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_answer_that_does_not_come_does_not_keep_the_account_from_stopping() {
        let (account, active, dir, log, answers) = about_to_stop().await;
        answers.send_replace(Answers::Later);
        assert!(hand_over(&account, "unanswered").await.unwrap().is_none());
        until_reached(&log, 1).await;
        let took = stop_for_good(&account, active).await;
        assert!(took < Duration::from_secs(15), "it took {took:?}");
        assert_eq!(reached(&log).len(), 1, "sent again while stopping");
        answers.send_replace(Answers::Now);

        let (account, active) = crate::account::auth::tests::restarted(account, &dir).await;
        until_reached(&log, 2).await;
        until_empty(&active).await;
        assert_eq!(reached(&log), ["unanswered", "unanswered"]);
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An account with nothing under way stops at once: no wait is for
    /// something that never lets go. The best of three, for a machine whose
    /// disk stands still at times.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_idle_account_stops_at_once() {
        let mut best = Duration::MAX;
        for _ in 0..3 {
            let (account, active, dir, _log, _answers) = about_to_stop().await;
            // What the start does by itself is over.
            sleep(Duration::from_secs(2)).await;
            best = best.min(stop_for_good(&account, active).await);
            let _ = std::fs::remove_dir_all(&dir);
            if best < Duration::from_secs(1) {
                return;
            }
        }
        panic!("it took {best:?} at best");
    }
}
