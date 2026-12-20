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
//! homeserver, or after [`SYNC_WAIT`] without one. What the room waits for
//! is shown ([`Waits`]); a retry the user asks for starts it at once. When a
//! session ends and the account stays, what was queued is deleted, so that
//! it never goes out in a later session.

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
    Client, Room,
    ruma::{
        EventId, MilliSecondsSinceUnixEpoch, OwnedEventId, OwnedRoomId, OwnedTransactionId, RoomId,
        TransactionId, api::error::ErrorKind,
    },
    send_queue::{LocalEcho, LocalEchoContent, RoomSendQueueUpdate},
    sleep::sleep,
    store::DependentQueuedRequestKind,
};
use matrix_sdk_ui::sync_service::State;
use serde_json::Value;
use tokio::sync::{broadcast::error::RecvError, watch};

use dirac_protocol::{
    BackendError, ErrorCode,
    rooms::RoomParams,
    timeline::{SendQueueWait, SendWaitReason},
};

use super::{
    Active,
    timeline::{EditTarget, edits_known_here},
};
use crate::{conn::Emitter, error::Result, util::raw_value};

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
    /// What each stopped room waits for.
    pub(crate) waits: Waits,
}

/// How long a stopped queue, or a file uploaded straight away, waits for
/// sync to answer after it lost the homeserver: one long poll of sliding
/// sync (its `poll_timeout`), within which a homeserver that can be reached
/// answers even when nothing happened. After that, the send itself is the
/// test of whether the homeserver can be reached, and the SDK asks it
/// whether the room is encrypted before anything goes in plaintext.
pub(super) const SYNC_WAIT: Duration = Duration::from_secs(30);

/// What each room whose queue stopped waits for, for showing it, and which
/// wait is the room's current one: a retry the user asks for, or a later
/// stop, replaces an earlier wait, which then neither shows nor starts
/// anything.
pub(crate) struct Waits {
    shown: watch::Sender<HashMap<OwnedRoomId, SendQueueWait>>,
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
    /// Starts a wait for the room, replacing any earlier one.
    fn start(&self, room_id: &RoomId) -> u64 {
        let mut current = self.current.lock().unwrap();
        current.0 += 1;
        let ticket = current.0;
        current.1.insert(room_id.to_owned(), ticket);
        ticket
    }

    /// Shows what the room waits for, while the wait is still its current
    /// one. Says whether it was.
    fn show(
        &self,
        room_id: &RoomId,
        ticket: u64,
        for_homeserver: bool,
        wait: Duration,
        reason: Option<SendWaitReason>,
    ) -> bool {
        let current = self.current.lock().unwrap();
        if current.1.get(room_id) != Some(&ticket) {
            return false;
        }
        let until =
            u64::from(MilliSecondsSinceUnixEpoch::now().0).saturating_add(wait.as_millis() as u64);
        let shown = SendQueueWait {
            until,
            for_homeserver,
            reason,
        };
        self.shown.send_modify(|waits| {
            waits.insert(room_id.to_owned(), shown);
        });
        true
    }

    /// Ends the room's wait, or any wait it has without `ticket`. Says
    /// whether the wait ended was the current one.
    fn end(&self, room_id: &RoomId, ticket: Option<u64>) -> bool {
        let mut current = self.current.lock().unwrap();
        let ended = match (current.1.get(room_id), ticket) {
            (Some(present), Some(ticket)) => *present == ticket,
            (Some(_), None) => true,
            (None, _) => false,
        };
        if ended {
            current.1.remove(room_id);
            self.shown
                .send_if_modified(|waits| waits.remove(room_id).is_some());
        }
        ended
    }

    /// What the room waits for now, then again at each change.
    pub(crate) fn follow(&self) -> watch::Receiver<HashMap<OwnedRoomId, SendQueueWait>> {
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
    /// queue: a file uploaded straight away must wait for the run's first
    /// sync just as the queue does, or it could go up in plaintext to a room
    /// that turned encryption on while this device was away. Fails once the
    /// session is ending.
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

/// Queued requests older than this are dropped at the next start instead of
/// being sent, as v1.9.x dropped its journal's.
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
            let DependentQueuedRequestKind::EditEvent { new_content } = request.kind else {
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

/// Holds the queue, drops what is stale, and returns what is left. Runs
/// before anything opens a room's queue: a queue opened while the whole
/// queue is enabled starts sending at once.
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
    let mut dropped = 0;
    for (room_id, echo) in echoes
        .into_iter()
        .flat_map(|(room_id, echoes)| echoes.into_iter().map(move |echo| (room_id.clone(), echo)))
    {
        let handle = match &echo.content {
            LocalEchoContent::Event { send_handle, .. }
            | LocalEchoContent::React { send_handle, .. }
            | LocalEchoContent::Redaction { send_handle, .. } => send_handle,
        };
        if stale(handle.created_at, now) {
            match handle.abort().await {
                Ok(_) => dropped += 1,
                Err(error) => tracing::warn!(%error, "could not drop a stale request"),
            }
        } else if let Some(content) = echo_content(&echo) {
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
    if dropped > 0 {
        tracing::info!(dropped, "dropped queued requests older than seven days");
    }
    kept
}

/// Lets the queue send once the run's first sync has been applied. Until
/// then the SDK only knows the rooms' state as the last run left it, and
/// would, for instance, send a file in plaintext to a room that turned
/// encryption on meanwhile. Offline, the queue stays held, as it would be
/// anyway.
pub(super) async fn release(active: Arc<Active>) {
    // No wait for the run's first sync: every message that would go in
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
    let mut states = active.sync.state();
    if matches!(states.get(), State::Offline | State::Error(_)) {
        gate.fall_behind();
    }
    let mut response = Box::pin(active.client.next_sync_response());
    loop {
        tokio::select! {
            state = states.next() => match state {
                Some(State::Offline | State::Error(_)) => gate.fall_behind(),
                Some(_) => {}
                None => return,
            },
            () = &mut response => {
                gate.catch_up();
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

/// What stopped a room's queue, from the error that stopped it, as far as
/// it tells.
fn wait_reason(error: &matrix_sdk::Error) -> Option<SendWaitReason> {
    let matrix_sdk::Error::Http(error) = error else {
        return None;
    };
    if let Some(answer) = error.as_client_api_error() {
        let code = answer.status_code.as_u16();
        return Some(if matches!(code, 429 | 503) {
            SendWaitReason::Refused
        } else {
            SendWaitReason::Status { code }
        });
    }
    if error.is_unanswered() {
        let seconds = matrix_sdk::send_queue::EVENT_SEND_TIMEOUT.as_secs();
        return Some(SendWaitReason::NoAnswer {
            seconds: u32::try_from(seconds).unwrap_or(u32::MAX),
        });
    }
    match **error {
        matrix_sdk::HttpError::Reqwest(_) | matrix_sdk::HttpError::Transport(_) => {
            Some(SendWaitReason::NoConnection)
        }
        _ => None,
    }
}

/// `pause`, or longer while the homeserver's rate limit pauses every request
/// to it (`matrix_sdk::homeserver_refused_until`).
fn past_refusal(active: &Active, pause: Duration) -> Duration {
    let refused = matrix_sdk::homeserver_refused_until(&active.client.homeserver())
        .map(|until| until.saturating_duration_since(matrix_sdk::ruma::time::Instant::now()))
        .unwrap_or_default();
    pause.max(refused)
}

/// Waits out a stopped queue's pause, then until sync has had a response if
/// it lost the homeserver meanwhile, for `limit` at most: whether a room
/// turned encryption on while this device was offline comes with that
/// response, as for a file uploaded straight away. Shows what the room
/// waits for meanwhile. Says whether the queue may start again: not when
/// the session ended, nor when a retry or a later stop replaced this wait.
async fn may_restart(
    gate: &Gate,
    room_id: &RoomId,
    pause: Duration,
    limit: Duration,
    reason: Option<SendWaitReason>,
) -> bool {
    let ticket = gate.waits.start(room_id);
    gate.waits
        .show(room_id, ticket, false, pause, reason.clone());
    sleep(pause).await;
    if !limit.is_zero()
        && gate.behind.load(Ordering::SeqCst)
        && gate.waits.show(room_id, ticket, true, limit, reason)
    {
        let _ = gate.caught_up_within(limit).await;
    }
    gate.waits.end(room_id, Some(ticket)) && gate.open()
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

/// Starts each room's queue again after a recoverable failure stopped it,
/// keeps the content of local echoes for showing them, and takes what this
/// client redacts out of the search index once the homeserver accepts it.
/// Runs for as long as the account is logged in.
pub(super) async fn keep_going(active: Arc<Active>) {
    let queue = active.client.send_queue();
    let mut errors = queue.subscribe_errors();
    let mut updates = queue.subscribe();
    // Recoverable failures in a row, by room.
    let mut failures: HashMap<OwnedRoomId, u32> = HashMap::new();
    // What stopped each room's queue last, for showing it.
    let mut reasons: HashMap<OwnedRoomId, Option<SendWaitReason>> = HashMap::new();
    let mut waiting: FuturesUnordered<matrix_sdk::BoxFuture<'static, (OwnedRoomId, bool)>> =
        FuturesUnordered::new();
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
    loop {
        tokio::select! {
            // A room whose queue stopped with no restart on its way (its
            // notice was missed, or came while this was busy) gets one.
            () = &mut next_sweep => {
                next_sweep = Box::pin(sleep(SWEEP));
                if !active.queue_gate.open() {
                    continue;
                }
                for room in active.client.joined_rooms() {
                    let room_id = room.room_id().to_owned();
                    if room.send_queue().is_enabled() || scheduled.contains_key(&room_id) {
                        continue;
                    }
                    let reason = reasons.get(&room_id).cloned().flatten();
                    let delay = past_refusal(&active, pause(failures.get(&room_id).copied().unwrap_or_default()));
                    *scheduled.entry(room_id.clone()).or_default() += 1;
                    let active = active.clone();
                    waiting.push(Box::pin(async move {
                        let restart = may_restart(&active.queue_gate, &room_id, delay, SYNC_WAIT, reason).await;
                        (room_id, restart)
                    }));
                }
            }
            error = errors.recv() => match error {
                Ok(error) if error.is_recoverable => {
                    let count = failures.entry(error.room_id.clone()).or_default();
                    // Held for the room's encryption: decided again soon,
                    // with no wait for sync on top, since each decision asks
                    // the homeserver itself.
                    let encryption = matches!(*error.error, matrix_sdk::Error::EncryptionHeld(_));
                    let delay = if encryption { encryption_pause(*count) } else { pause(*count) };
                    // Never before the homeserver's refusal is over: the
                    // send would only wait at its gate.
                    let delay = past_refusal(&active, delay);
                    let limit = if encryption { Duration::ZERO } else { SYNC_WAIT };
                    *count = count.saturating_add(1);
                    let reason = wait_reason(&error.error);
                    reasons.insert(error.room_id.clone(), reason.clone());
                    tracing::info!(room_id = %error.room_id, ?delay, "the room's queue stopped; trying again later");
                    let active = active.clone();
                    let room_id = error.room_id;
                    *scheduled.entry(room_id.clone()).or_default() += 1;
                    waiting.push(Box::pin(async move {
                        let restart = may_restart(&active.queue_gate, &room_id, delay, limit, reason).await;
                        (room_id, restart)
                    }));
                }
                // A send refused because the account is no longer in the
                // room, on a homeserver that did not tell the sync.
                Ok(error) => {
                    if matches!(error.error.client_api_error_kind(), Some(ErrorKind::Forbidden)) {
                        active.check_in_background(&error.room_id);
                    }
                }
                // Notices of stops were missed: the stopped rooms are looked
                // at now.
                Err(RecvError::Lagged(_)) => next_sweep = Box::pin(sleep(Duration::ZERO)),
                Err(RecvError::Closed) => return,
            },
            update = updates.recv() => match update {
                Ok(update) => match update.update {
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
                    RoomSendQueueUpdate::SendError { transaction_id, is_recoverable, .. } => {
                        if !is_recoverable {
                            active
                                .timelines
                                .queued_edit_failed(transaction_id.as_str(), true);
                        }
                    }
                    RoomSendQueueUpdate::RetryEvent { transaction_id } => {
                        active
                            .timelines
                            .queued_edit_failed(transaction_id.as_str(), false);
                    }
                    RoomSendQueueUpdate::CancelledLocalEvent { transaction_id } => {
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
                // accepted.
                Err(RecvError::Lagged(_)) => {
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
                if restart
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

impl Active {
    /// What the room's queue waits for, again at each change.
    pub(super) async fn send_queue_wait_stream(
        &self,
        params: RoomParams,
        emitter: &Emitter,
    ) -> Result<()> {
        let room_id = Active::room_id(&params.room_id)?;
        let mut waits = self.queue_gate.waits.follow();
        let mut shown = None;
        let mut first = true;
        loop {
            let wait = waits.borrow_and_update().get(&room_id).cloned();
            if first || wait != shown {
                emitter.snap(&wait);
                shown = wait;
                first = false;
            }
            if waits.changed().await.is_err() {
                return Ok(());
            }
        }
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

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::UInt;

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

    #[tokio::test]
    async fn a_stopped_queue_waits_for_a_response_after_being_offline() {
        let gate = Arc::new(Gate::default());
        let restart = |gate: &Arc<Gate>| {
            let gate = gate.clone();
            tokio::spawn(async move {
                may_restart(
                    &gate,
                    &room(),
                    Duration::from_millis(10),
                    Duration::from_secs(10),
                    None,
                )
                .await
            })
        };
        // Not released yet: the release starts the queue.
        assert!(!restart(&gate).await.unwrap());
        gate.released.store(true, Ordering::SeqCst);
        assert!(restart(&gate).await.unwrap(), "never offline");
        assert!(
            gate.waits.follow().borrow().is_empty(),
            "nothing left shown"
        );

        gate.fall_behind();
        let mut follow = gate.waits.follow();
        let waiter = restart(&gate);
        // After its pause, it waits for a response from the homeserver, and
        // shows that.
        follow
            .wait_for(|waits| waits.get(&room()).is_some_and(|wait| wait.for_homeserver))
            .await
            .unwrap();
        assert!(!waiter.is_finished(), "offline since the last response");
        gate.catch_up();
        let restarted = tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .expect("a response lets the queue start")
            .unwrap();
        assert!(restarted);
        assert!(gate.waits.follow().borrow().is_empty());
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
                may_restart(
                    &gate,
                    &room(),
                    Duration::from_millis(50),
                    Duration::from_millis(300),
                    None,
                )
                .await
            })
        };
        // First the pause, then the wait for sync, each shown with its end.
        let pause = follow
            .wait_for(|waits| waits.contains_key(&room()))
            .await
            .unwrap()
            .clone();
        assert!(!pause[&room()].for_homeserver);
        let for_sync = follow
            .wait_for(|waits| waits.get(&room()).is_some_and(|wait| wait.for_homeserver))
            .await
            .unwrap()
            .clone();
        assert!(for_sync[&room()].until >= pause[&room()].until);
        let restarted = tokio::time::timeout(Duration::from_secs(5), waiter)
            .await
            .expect("the wait for sync has an end")
            .unwrap();
        assert!(restarted, "without a response, the send itself is the test");
        assert!(started.elapsed() >= Duration::from_millis(350));
        assert!(gate.waits.follow().borrow().is_empty());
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
    async fn a_retry_ends_the_wait_it_replaces() {
        let gate = Arc::new(Gate::default());
        gate.released.store(true, Ordering::SeqCst);
        gate.fall_behind();
        let waiter = {
            let gate = gate.clone();
            tokio::spawn(async move {
                may_restart(
                    &gate,
                    &room(),
                    Duration::from_millis(50),
                    Duration::from_secs(10),
                    None,
                )
                .await
            })
        };
        let mut follow = gate.waits.follow();
        follow
            .wait_for(|waits| waits.contains_key(&room()))
            .await
            .unwrap();
        // What `resume` does before it starts the queue.
        assert!(gate.waits.end(&room(), None));
        assert!(
            gate.waits.follow().borrow().is_empty(),
            "nothing shown after a retry"
        );
        gate.catch_up();
        let restarted = tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .unwrap()
            .unwrap();
        assert!(
            !restarted,
            "the replaced wait starts nothing: the retry did"
        );
        assert!(
            gate.waits.follow().borrow().is_empty(),
            "nor shows anything"
        );
    }

    #[test]
    fn the_pause_grows_and_stops_growing() {
        assert_eq!(pause(0), Duration::from_secs(5));
        assert_eq!(pause(1), Duration::from_secs(10));
        assert_eq!(pause(3), Duration::from_secs(60));
        assert_eq!(pause(u32::MAX), Duration::from_secs(60));
    }
}
