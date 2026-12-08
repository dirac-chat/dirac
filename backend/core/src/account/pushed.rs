//! The pushes for the account (see `crate::push`).
//!
//! A push is handled once what it produced is durable: a notification or a
//! clear only when a notifier that keeps a record of what it showed (a
//! subscriber of `notifications` with `acknowledges`) acknowledged it
//! (`notifications.ack`), a decision that nothing is to be shown at once.
//! Anything else is a failure, and the push is handed over again later: an
//! event told already is then sent again, which a notifier takes as the
//! same notification.
//!
//! While the account's sync runs, the sync judges what it brings; a push
//! waits a moment for the sync to judge its event, and fetches the event
//! itself when it does not (a sync that is stalled, offline, or that took
//! the event in silently in the first answer of a run). Otherwise the push
//! fetches the event with the SDK's notification client, which in one
//! process with the sync takes the sync's turn at the keys while the sync
//! is stopped (or waits for the running one), and the event is judged by
//! this device's rules (`notifications::notice`), never by the homeserver's
//! push rules. A room this device does not know yet (joined elsewhere) is
//! taken from what the notification client fetched.
//!
//! An event that cannot be read in time is told as unread, at the level a
//! message of the room has (`notice_unreadable`), and kept, by its ID, also
//! for the next run: once a key of its room arrives (with a later push, or
//! the sync), it is fetched again and told with what it says now, which
//! replaces the first notification; where it does not notify (any more:
//! redacted, its sender ignored, the room left), the first is taken down
//! (`readElsewhere` with its event).
//!
//! A count of zero closes existing notifications. An event a later push
//! brings is checked against the account's own receipts and read marker.

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use dirac_protocol::{BackendError, ErrorCode, notifications::AckParams, push::ReadElsewhere};
use futures_util::{StreamExt, pin_mut};
use matrix_sdk::{
    Room, RoomState,
    config::RequestConfig,
    deserialized_responses::{EncryptionInfo, TimelineEvent, TimelineEventKind},
    ruma::{OwnedEventId, OwnedRoomId, time::Instant},
};
use matrix_sdk_ui::{
    notification_client::{
        NotificationClient, NotificationProcessSetup, NotificationStatus, RawNotificationEvent,
    },
    sync_service::State,
};
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast::{self, error::RecvError};

use super::{
    Active,
    ledger::{fully_read, notification_was_read},
    notifications::{Recent, Telling, is_redacted, notice_unreadable, notice_with, settle, tell},
};
use crate::{
    conn::Emitter,
    host::Host,
    push::{Push, PushOutcome},
};

/// How many events told unread are kept to tell again, the newest.
const UNREAD_KEPT: usize = 64;

/// How long a push waits for a running sync to judge its event before it
/// fetches the event itself.
const SYNC_GRACE: Duration = Duration::from_secs(4);

/// How long an event fetched again, once its key arrived, may take.
const REFETCH_PATIENCE: Duration = Duration::from_secs(15);

const ENCRYPTED: &str = "m.room.encrypted";

/// The key the events told unread are kept under, IDs only, so that a
/// process ended between two pushes still tells them once readable.
pub(crate) fn unread_key(slot: &str) -> String {
    format!("push-unread/{slot}")
}

/// An event told unread, or kept to judge once it can be read.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Kept {
    room_id: OwnedRoomId,
    event_id: OwnedEventId,
    /// A notification without its content went out for it.
    shown: bool,
}

pub(crate) struct Pushes {
    host: Arc<dyn Host>,
    slot: String,
    /// Held while a push fetches, or a clear goes out, one at a time; with
    /// the client that fetches, made for the first.
    turn: tokio::sync::Mutex<Option<Arc<NotificationClient>>>,
    read_elsewhere: broadcast::Sender<ReadElsewhere>,
    seq: AtomicU64,
    /// Events that could not be read, to judge again once they can.
    unread: Mutex<Vec<Kept>>,
    /// Keeps the writes of `unread` in order.
    saving: tokio::sync::Mutex<()>,
    /// How many subscribers acknowledge what they take.
    acknowledgers: Arc<AtomicUsize>,
    /// What they acknowledged: event IDs, and `readElsewhere` values.
    acked: Mutex<(Recent<String>, Recent<u64>)>,
    /// Woken when anything a push may wait on changed.
    wake: tokio::sync::Notify,
}

/// A subscriber that acknowledges, for as long as it is held.
pub(crate) struct Acknowledger(Arc<AtomicUsize>);

impl Drop for Acknowledger {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Pushes {
    pub(crate) fn new(host: Arc<dyn Host>, slot: String) -> Self {
        Self {
            host,
            slot,
            turn: Default::default(),
            read_elsewhere: broadcast::channel(8).0,
            seq: AtomicU64::new(0),
            unread: Default::default(),
            saving: Default::default(),
            acknowledgers: Default::default(),
            acked: Default::default(),
            wake: Default::default(),
        }
    }

    /// Wakes the pushes that wait on a judgment or an acknowledgment.
    pub(crate) fn wake(&self) {
        self.wake.notify_waiters();
    }

    pub(crate) fn acknowledger(&self) -> Acknowledger {
        self.acknowledgers.fetch_add(1, Ordering::SeqCst);
        self.wake();
        Acknowledger(self.acknowledgers.clone())
    }

    /// `notifications.ack`.
    pub(crate) fn ack(&self, params: AckParams) {
        {
            let mut acked = self.acked.lock().unwrap();
            for id in params.event_ids {
                acked.0.insert(id);
            }
            for seq in params.read_elsewhere {
                acked.1.insert(seq);
            }
        }
        self.wake();
    }

    fn acked_event(&self, id: &str) -> bool {
        self.acked.lock().unwrap().0.contains(&id.to_owned())
    }

    fn acked_clear(&self, seq: u64) -> bool {
        self.acked.lock().unwrap().1.contains(&seq)
    }

    fn acknowledged_by_anyone(&self) -> bool {
        self.acknowledgers.load(Ordering::SeqCst) > 0
    }

    /// Waits until `done`, or the deadline; says whether it is done.
    async fn until(&self, deadline: Instant, mut done: impl FnMut() -> bool) -> bool {
        loop {
            let notified = self.wake.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if done() {
                return true;
            }
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            if matrix_sdk::timeout::timeout(notified, deadline - now)
                .await
                .is_err()
            {
                return done();
            }
        }
    }

    /// Takes in what an earlier run kept.
    async fn load_unread(&self) -> Vec<Kept> {
        let stored = match self.host.load(&unread_key(&self.slot)).await {
            Ok(Some(json)) => serde_json::from_str::<Vec<Kept>>(&json).unwrap_or_default(),
            _ => Vec::new(),
        };
        let mut unread = self.unread.lock().unwrap();
        for kept in &stored {
            if !unread.iter().any(|k| k.event_id == kept.event_id) {
                unread.insert(0, kept.clone());
            }
        }
        let over = unread.len().saturating_sub(UNREAD_KEPT);
        unread.drain(..over);
        unread.clone()
    }

    /// Writes the list as it is now.
    async fn save_unread(&self) {
        let _order = self.saving.lock().await;
        let json = serde_json::to_string(&*self.unread.lock().unwrap());
        let key = unread_key(&self.slot);
        let saved = match json {
            Ok(json) if json == "[]" => self.host.remove(&key).await,
            Ok(json) => self.host.save(&key, &json).await,
            Err(error) => Err(error.to_string()),
        };
        if let Err(error) = saved {
            tracing::warn!(%error, "could not keep the events told unread");
        }
    }

    async fn keep_unread(&self, kept: Kept) {
        {
            let mut unread = self.unread.lock().unwrap();
            if let Some(old) = unread.iter().position(|k| k.event_id == kept.event_id) {
                let old = unread.remove(old);
                unread.push(Kept {
                    shown: old.shown || kept.shown,
                    ..kept
                });
            } else {
                unread.push(kept);
            }
            let over = unread.len().saturating_sub(UNREAD_KEPT);
            unread.drain(..over);
        }
        self.save_unread().await;
    }

    fn kept(&self, event_id: &OwnedEventId) -> Option<Kept> {
        self.unread
            .lock()
            .unwrap()
            .iter()
            .find(|k| k.event_id == *event_id)
            .cloned()
    }

    /// The events kept of the rooms `of` accepts.
    fn kept_of(&self, of: impl Fn(&OwnedRoomId) -> bool) -> Vec<Kept> {
        self.unread
            .lock()
            .unwrap()
            .iter()
            .filter(|k| of(&k.room_id))
            .cloned()
            .collect()
    }

    async fn forget_unread(&self, settled: &[OwnedEventId]) {
        if settled.is_empty() {
            return;
        }
        self.unread
            .lock()
            .unwrap()
            .retain(|k| !settled.contains(&k.event_id));
        self.save_unread().await;
    }
}

/// Whether the homeserver refused the pushed event for good: unknown to it
/// (404) or not to be seen by the account (403). Anything else may pass.
fn refused(error: &matrix_sdk::Error) -> bool {
    error
        .as_client_api_error()
        .is_some_and(|error| matches!(error.status_code.as_u16(), 403 | 404))
}

fn failed(code: ErrorCode, what: &str) -> PushOutcome {
    PushOutcome::Failed(BackendError::new(code, what))
}

/// What fetching a pushed event came to.
enum Fetched {
    /// A notification went out for it.
    Told,
    /// Nothing is to be shown.
    Nothing,
    Failed(PushOutcome),
}

impl Active {
    /// Handles a push for the account, by `deadline`; see the module.
    pub(crate) async fn handle_push(
        self: &Arc<Self>,
        push: &Push,
        deadline: Instant,
    ) -> PushOutcome {
        self.pusher.pushed();
        let Some(event_id) = &push.event_id else {
            // A push of the count alone: once it is zero, everything was
            // read, here or elsewhere. The count is the account's, so the
            // room a push may name does not narrow it.
            if push.unread == Some(0) {
                return self.clear(deadline).await;
            }
            return PushOutcome::Nothing;
        };
        let Ok(event_id) = OwnedEventId::try_from(event_id.as_str()) else {
            return failed(ErrorCode::BadRequest, "not an event ID");
        };
        let Some(Ok(room_id)) = push.room_id.as_deref().map(OwnedRoomId::try_from) else {
            return failed(ErrorCode::BadRequest, "a push for an event names its room");
        };
        if let Some(outcome) = self.told_already(&event_id, deadline).await {
            return outcome;
        }
        // Kept unread: a key may have come since.
        if let Some(kept) = self.pushes.kept(&event_id) {
            if read_again(self, &kept).await {
                self.pushes
                    .forget_unread(std::slice::from_ref(&event_id))
                    .await;
            }
            if let Some(outcome) = self.told_already(&event_id, deadline).await {
                return outcome;
            }
            return PushOutcome::Nothing;
        }
        // The sync judges what it brings, if it brings this event soon: it
        // may be stalled, or have taken the event in silently already.
        let silent = {
            let mut told = self.told.lock().unwrap();
            let silent = told.silent.contains(&event_id);
            if !silent {
                told.awaited.insert(event_id.clone());
            }
            silent
        };
        if matches!(self.sync.state().get(), State::Running) && !silent {
            let grace = deadline.min(Instant::now() + SYNC_GRACE);
            self.pushes
                .until(grace, || {
                    let told = self.told.lock().unwrap();
                    told.was_told(&event_id) || told.judged.contains(&event_id)
                })
                .await;
            if let Some(outcome) = self.told_already(&event_id, deadline).await {
                return outcome;
            }
            if self.told.lock().unwrap().judged.contains(&event_id) {
                return PushOutcome::Nothing;
            }
        }
        // Fetched in a task of the account's own: should the caller stop
        // waiting, the fetch still finishes what it began (it may hold the
        // sync's turn at the keys), and it ends with the session.
        let (sender, answer) = tokio::sync::oneshot::channel();
        let active = self.clone();
        let room = room_id.clone();
        let event = event_id.clone();
        self.tasks.spawn_tracked(async move {
            let _ = sender.send(active.fetch_pushed(&room, &event).await);
        });
        let remaining = deadline.saturating_duration_since(Instant::now());
        match matrix_sdk::timeout::timeout(answer, remaining).await {
            Ok(Ok(Fetched::Told)) => self.acknowledged(&event_id, deadline).await,
            Ok(Ok(Fetched::Nothing)) => PushOutcome::Nothing,
            Ok(Ok(Fetched::Failed(outcome))) => outcome,
            Ok(Err(_)) => failed(ErrorCode::Cancelled, "the account's session ended"),
            Err(_) => failed(
                ErrorCode::Timeout,
                "the pushed event was not fetched in time",
            ),
        }
    }

    /// What a push of an event told already comes to: nothing more where a
    /// notifier acknowledged it, or the read decided it; otherwise the same
    /// notification again, until a notifier acknowledges it.
    async fn told_already(&self, id: &OwnedEventId, deadline: Instant) -> Option<PushOutcome> {
        if self.pushes.acked_event(id.as_str()) {
            return Some(PushOutcome::Nothing);
        }
        let room_id = {
            let told = self.told.lock().unwrap();
            if !told.was_told(id) {
                return None;
            }
            told.sent(id.as_str())
                .and_then(|sent| OwnedRoomId::try_from(sent.room_id.as_str()).ok())
        };
        let Some(room_id) = room_id else {
            return Some(PushOutcome::Nothing);
        };
        let remaining = deadline.saturating_duration_since(Instant::now());
        match matrix_sdk::timeout::timeout(self.replay(id, &room_id), remaining).await {
            Ok(Ok(true)) => Some(self.acknowledged(id, deadline).await),
            Ok(Ok(false)) => Some(PushOutcome::Nothing),
            Ok(Err(outcome)) => Some(outcome),
            Err(_) => Some(failed(
                ErrorCode::Timeout,
                "the event could not be checked before the notification retry",
            )),
        }
    }

    /// Validates a retry against the homeserver even if the normal sync
    /// has stopped. A deletion the cache already knows wins immediately.
    async fn replay(&self, id: &OwnedEventId, room_id: &OwnedRoomId) -> Result<bool, PushOutcome> {
        let known = self.client.get_room(room_id);
        let cache = match &known {
            Some(room) => crate::util::room_event_cache(room).await,
            None => None,
        };
        if let Some((cache, _handles)) = &cache
            && matches!(cache.find_event(id).await, Ok(Some(event)) if is_redacted(&event))
        {
            self.withdraw_retry(room_id, id);
            return Ok(false);
        }
        let room = match known {
            Some(room) if room.state() == RoomState::Joined => Some(room),
            _ => self
                .pushes
                .turn
                .lock()
                .await
                .as_ref()
                .and_then(|client| room_of(self, client, room_id)),
        }
        .ok_or_else(|| failed(ErrorCode::NotFound, "the room is not known"))?;
        let event = match room.event(id, Some(RequestConfig::short_retry())).await {
            Ok(event) => event,
            // Gone, or no longer to be seen here: nothing is owed for it,
            // and kept, the push would hold its account's later ones.
            Err(error) if refused(&error) => {
                self.withdraw_retry(room_id, id);
                return Ok(false);
            }
            Err(error) => {
                tracing::debug!(%error, "could not check a notification retry");
                return Err(failed(
                    ErrorCode::Network,
                    "could not check the pushed event again",
                ));
            }
        };
        if is_redacted(&event) {
            self.withdraw_retry(room_id, id);
            return Ok(false);
        }
        // As with the late-key live path, hold the applied view and the
        // cache copy through publication. A clear can also retire the row
        // while the request is in flight, so read it under Told's lock.
        let applied = self.client.hold_applied_sync().await;
        if !applied.state.settled() {
            return Err(failed(
                ErrorCode::Cancelled,
                "the room's sync is still being applied",
            ));
        }
        let publish = |current: Option<&TimelineEvent>| {
            if current.is_some_and(is_redacted) {
                self.withdraw_retry(room_id, id);
                return Ok(false);
            }
            let told = self.told.lock().unwrap();
            let Some(notification) = told.sent(id.as_str()) else {
                return Ok(false);
            };
            if self.pushes.acked_event(id.as_str()) {
                return Ok(false);
            }
            self.notifications.send(notification.clone()).map_err(|_| {
                failed(
                    ErrorCode::Cancelled,
                    "nothing listens for the account's notifications",
                )
            })?;
            Ok(true)
        };
        match &cache {
            Some((cache, _handles)) => cache
                .with_current_event(id, publish)
                .await
                .map_err(|_| failed(ErrorCode::Internal, "could not check the cached event"))?,
            None => publish(None),
        }
    }

    fn withdraw_retry(&self, room_id: &OwnedRoomId, id: &OwnedEventId) {
        settle(self, id);
        self.take_down(Some(room_id.to_string()), Some(id.to_string()));
    }

    /// Waits until a notifier acknowledged the notification of `id`.
    async fn acknowledged(&self, id: &OwnedEventId, deadline: Instant) -> PushOutcome {
        let acked = self
            .pushes
            .until(deadline, || {
                self.pushes.acknowledged_by_anyone() && self.pushes.acked_event(id.as_str())
            })
            .await;
        if acked {
            PushOutcome::Notified
        } else if !self.pushes.acknowledged_by_anyone() {
            failed(
                ErrorCode::Cancelled,
                "nothing acknowledges the account's notifications",
            )
        } else {
            failed(
                ErrorCode::Timeout,
                "the notification was not acknowledged in time",
            )
        }
    }

    /// Closes what is shown and retires notifications already published.
    async fn clear(self: &Arc<Self>, deadline: Instant) -> PushOutcome {
        let remaining = deadline.saturating_duration_since(Instant::now());
        // After the fetches under way, which come first.
        let Ok(_turn) = matrix_sdk::timeout::timeout(self.pushes.turn.lock(), remaining).await
        else {
            return failed(ErrorCode::Timeout, "the clear did not get its turn in time");
        };
        let kept: Vec<_> = self
            .pushes
            .kept_of(|_| true)
            .into_iter()
            .filter(|kept| kept.shown)
            .map(|k| k.event_id)
            .collect();
        let seq = {
            let mut told = self.told.lock().unwrap();
            told.clear_notifications();
            self.take_down(None, None)
        };
        self.pushes.forget_unread(&kept).await;
        let acked = self
            .pushes
            .until(deadline, || {
                self.pushes.acknowledged_by_anyone() && self.pushes.acked_clear(seq)
            })
            .await;
        if acked {
            PushOutcome::Cleared
        } else if !self.pushes.acknowledged_by_anyone() {
            failed(
                ErrorCode::Cancelled,
                "nothing acknowledges the account's notifications",
            )
        } else {
            failed(ErrorCode::Timeout, "the clear was not acknowledged in time")
        }
    }

    async fn fetch_pushed(
        self: &Arc<Self>,
        room_id: &OwnedRoomId,
        event_id: &OwnedEventId,
    ) -> Fetched {
        let mut turn = self.pushes.turn.lock().await;
        // Told by the sync, or an earlier push, while this one waited.
        if self.told.lock().unwrap().was_told(event_id) {
            return Fetched::Told;
        }
        let client = match &*turn {
            Some(client) => client.clone(),
            None => {
                let setup = NotificationProcessSetup::SingleProcess {
                    sync_service: self.sync.clone(),
                };
                match NotificationClient::new(self.client.clone(), setup).await {
                    Ok(client) => {
                        // This device's rules decide, not the homeserver's.
                        let client = Arc::new(client.with_push_rules_filter(false));
                        *turn = Some(client.clone());
                        client
                    }
                    Err(error) => {
                        tracing::warn!("could not set up the notification client");
                        tracing::debug!(%error, "the notification client");
                        return Fetched::Failed(failed(
                            ErrorCode::Internal,
                            "could not set up the notification client",
                        ));
                    }
                }
            }
        };
        let fetched = match client.get_notification(room_id, event_id).await {
            Ok(NotificationStatus::Event(item)) => match item.raw_event {
                RawNotificationEvent::Timeline(raw) => Some((raw, item.encryption_info)),
                // An invitation is told by the invitations themselves.
                RawNotificationEvent::Invite(_) => return Fetched::Nothing,
            },
            // Redacted: written down for the search index, as nothing else
            // of this device may have heard of it.
            Ok(NotificationStatus::EventRedacted) => {
                self.search_deleted_seen(room_id.as_str(), [event_id.to_string()])
                    .await;
                return Fetched::Nothing;
            }
            // From someone ignored.
            Ok(NotificationStatus::EventFilteredOut) => {
                return Fetched::Nothing;
            }
            Ok(NotificationStatus::EventNotFound) => None,
            Err(error) => {
                tracing::debug!(%error, "the notification client did not fetch the event");
                None
            }
        };
        // Not among what the short sync brought (a room joined elsewhere
        // with many messages since), nor found through the room this device
        // knows: asked for by itself, in the room as the notification client
        // or this device knows it.
        let (raw, info) = match fetched {
            Some(fetched) => fetched,
            None => {
                let Some(room) = room_of(self, &client, room_id) else {
                    return Fetched::Failed(failed(ErrorCode::NotFound, "the room is not known"));
                };
                match room
                    .event(event_id, Some(RequestConfig::short_retry()))
                    .await
                {
                    Ok(event) => {
                        let info = event.encryption_info().cloned();
                        (event.into_raw(), info)
                    }
                    // The homeserver's answer that the event is gone or not
                    // to be seen (a room left since, say): nothing is owed.
                    Err(error) if refused(&error) => return Fetched::Nothing,
                    Err(error) => {
                        tracing::debug!(%error, "could not fetch the pushed event");
                        return Fetched::Failed(failed(
                            ErrorCode::Network,
                            "could not fetch the pushed event",
                        ));
                    }
                }
            }
        };
        // Only the event asked for is told about.
        if raw
            .get_field::<OwnedEventId>("event_id")
            .ok()
            .flatten()
            .as_ref()
            != Some(event_id)
        {
            return Fetched::Failed(failed(ErrorCode::Internal, "another event came back"));
        }
        let Some(room) = room_of(self, &client, room_id) else {
            return Fetched::Failed(failed(ErrorCode::NotFound, "the room is not known"));
        };
        let event = TimelineEvent::from_plaintext(raw.clone());
        // The small sync for this push brings room account data even when
        // the normal sync is stopped. It may have a newer m.fully_read.
        let marker = match client.get_room(room_id) {
            Some(room) => fully_read(&room).await,
            None => None,
        };
        if notification_was_read(&room, &event, marker.as_deref()).await {
            settle(self, event_id);
            return Fetched::Nothing;
        }
        if raw.get_field::<String>("type").ok().flatten().as_deref() == Some(ENCRYPTED) {
            // Kept whether it is told now or not: read later, it may mention
            // the user; or a key that came meanwhile reads it now.
            let telling = notice_unreadable(self, &room, &event)
                .await
                .map(|notification| tell(self, notification, false));
            let kept = Kept {
                room_id: room_id.clone(),
                event_id: event_id.clone(),
                shown: telling == Some(Telling::Sent),
            };
            self.pushes.keep_unread(kept.clone()).await;
            drop(turn);
            if read_again(self, &kept).await {
                self.pushes
                    .forget_unread(std::slice::from_ref(event_id))
                    .await;
            }
            let told = self.told.lock().unwrap().was_told(event_id);
            return fetched_of(telling, told);
        }
        let telling = notice_with(self, &room, &event, info.as_deref())
            .await
            .map(|notification| tell(self, notification, true));
        fetched_of(telling, false)
    }

    /// Takes down notifications: of an event, of a room, or with neither,
    /// all of the account's. Returns the value's `seq`.
    fn take_down(&self, room_id: Option<String>, event_id: Option<String>) -> u64 {
        let seq = self.pushes.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = self.pushes.read_elsewhere.send(ReadElsewhere {
            room_id,
            event_id,
            seq,
        });
        seq
    }

    pub(super) async fn read_elsewhere_stream(
        &self,
        emitter: &Emitter,
    ) -> crate::error::Result<()> {
        // Listened to before the first value goes out: nothing is missed.
        let mut feed = self.pushes.read_elsewhere.subscribe();
        emitter.snap(&None::<ReadElsewhere>);
        loop {
            match feed.recv().await {
                Ok(read) => emitter.snap(&Some(read)),
                Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => return Ok(()),
            }
        }
    }
}

fn fetched_of(telling: Option<Telling>, told: bool) -> Fetched {
    match telling {
        Some(Telling::Sent) => Fetched::Told,
        Some(Telling::Nobody) => Fetched::Failed(failed(
            ErrorCode::Cancelled,
            "nothing listens for the account's notifications",
        )),
        _ if told => Fetched::Told,
        _ => Fetched::Nothing,
    }
}

/// The room of a pushed event: as this device knows it when it is in it,
/// else as the notification client found it (joined on another device).
fn room_of(active: &Active, client: &NotificationClient, room_id: &OwnedRoomId) -> Option<Room> {
    let known = active.client.get_room(room_id);
    if known
        .as_ref()
        .is_some_and(|r| r.state() == RoomState::Joined)
    {
        return known;
    }
    client
        .get_room(room_id)
        .filter(|r| r.state() == RoomState::Joined)
        .or(known)
}

/// Fetches a kept event again and tells what it says now, or takes down
/// what was told of it. Says whether it is settled; false while it still
/// cannot be read, or fetched, or its room is not known here yet.
async fn read_again(active: &Arc<Active>, kept: &Kept) -> bool {
    let Some(room) = active.client.get_room(&kept.room_id) else {
        return false;
    };
    // Fetched again, never decrypted from what was kept: what the event is
    // now (redacted, say) decides.
    let fetched = matrix_sdk::timeout::timeout(
        room.event(&kept.event_id, Some(RequestConfig::short_retry())),
        REFETCH_PATIENCE,
    )
    .await;
    let Ok(Ok(event)) = fetched else {
        return false;
    };
    // Taken back meanwhile: nothing is told of it, whatever its key.
    if is_redacted(&event) || notification_was_read(&room, &event, None).await {
        if settle(active, &kept.event_id) || kept.shown {
            active.take_down(
                Some(kept.room_id.to_string()),
                Some(kept.event_id.to_string()),
            );
        }
        return true;
    }
    if matches!(event.kind, TimelineEventKind::UnableToDecrypt { .. })
        || event
            .raw()
            .get_field::<String>("type")
            .ok()
            .flatten()
            .as_deref()
            == Some(ENCRYPTED)
    {
        return false;
    }
    let info: Option<Arc<EncryptionInfo>> = event.encryption_info().cloned();
    match notice_with(active, &room, &event, info.as_deref()).await {
        Some(notification) => !matches!(tell(active, notification, true), Telling::Nobody),
        None => {
            if settle(active, &kept.event_id) || kept.shown {
                active.take_down(
                    Some(kept.room_id.to_string()),
                    Some(kept.event_id.to_string()),
                );
            }
            true
        }
    }
}

/// Reads the events told unread once a key of their room arrives, and
/// tells what they say, or takes the notification down; for as long as the
/// account runs. What an earlier run kept is taken in and tried first.
pub(super) async fn unread_task(active: Arc<Active>) {
    let Some(keys) = active.client.encryption().room_keys_received_stream().await else {
        return;
    };
    pin_mut!(keys);
    // After listening: a key that arrives meanwhile is not missed.
    let loaded = active.pushes.load_unread().await;
    retry(&active, loaded).await;
    while let Some(received) = keys.next().await {
        let rooms: Option<Vec<OwnedRoomId>> = received
            .ok()
            .map(|keys| keys.iter().map(|key| key.room_id.clone()).collect());
        // Missed keys could be of any room.
        let pending = active
            .pushes
            .kept_of(|room| rooms.as_ref().is_none_or(|rooms| rooms.contains(room)));
        retry(&active, pending).await;
    }
}

async fn retry(active: &Arc<Active>, pending: Vec<Kept>) {
    let mut settled = Vec::new();
    for kept in pending {
        if read_again(active, &kept).await {
            settled.push(kept.event_id);
        }
    }
    active.pushes.forget_unread(&settled).await;
}

#[cfg(test)]
mod tests {
    use dirac_protocol::notifications::{MessageLevel, UnreadRules};
    use matrix_sdk::{
        ruma::{event_id, room_id, serde::Raw},
        sync::{JoinedRoomUpdate, RoomUpdates},
    };
    use serde_json::json;

    use super::*;

    #[tokio::test(flavor = "multi_thread")]
    async fn an_event_the_homeserver_refuses_is_owed_nothing() {
        let room_id = room_id!("!refused:example.org");
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |request| {
            if request.method == "POST" && request.path.contains("/join") {
                Some((200, json!({ "room_id": room_id })))
            } else if request.method == "GET" && request.path.contains("/event/") {
                Some(if request.path.ends_with("forbidden") {
                    (
                        403,
                        json!({ "errcode": "M_FORBIDDEN", "error": "not a member" }),
                    )
                } else if request.path.ends_with("unreachable") {
                    (
                        502,
                        json!({ "errcode": "M_UNKNOWN", "error": "bad gateway" }),
                    )
                } else {
                    (404, json!({ "errcode": "M_NOT_FOUND", "error": "gone" }))
                })
            } else {
                None
            }
        })
        .await;
        active.client.join_room_by_id(room_id).await.unwrap();
        let mut rules = UnreadRules::default();
        rules.defaults.room = MessageLevel::NotifyLoud;
        account.inner.set_unread_rules(rules).await.unwrap();
        let mut feed = active.notifications.subscribe();
        let mut clears = active.pushes.read_elsewhere.subscribe();
        let ids =
            ["$gone", "$forbidden", "$unreachable"].map(|id| OwnedEventId::try_from(id).unwrap());
        for id in &ids {
            let mut joined = JoinedRoomUpdate::default();
            joined.timeline.events.push(TimelineEvent::from_plaintext(
                Raw::from_json_string(
                    json!({
                        "event_id": id, "type": "m.room.message", "sender": "@writer:example.org",
                        "origin_server_ts": 2, "content": { "msgtype": "m.text", "body": "hi" },
                    })
                    .to_string(),
                )
                .unwrap(),
            ));
            let mut updates = RoomUpdates::default();
            updates.joined.insert(room_id.to_owned(), joined);
            super::super::notifications::announce(&active, &updates).await;
            feed.try_recv().expect("told, not acknowledged");
        }

        // Handed over again: the homeserver says the event is gone or not
        // to be seen. Nothing is owed, and what was told of it goes.
        for id in &ids[..2] {
            let outcome = active
                .told_already(id, Instant::now() + Duration::from_secs(10))
                .await;
            assert_eq!(outcome, Some(PushOutcome::Nothing), "{id}");
            let clear = clears.try_recv().expect("the notification was withdrawn");
            assert_eq!(clear.event_id.as_deref(), Some(id.as_str()));
        }
        // A homeserver that fails for now leaves the push owed.
        let outcome = active
            .told_already(&ids[2], Instant::now() + Duration::from_secs(10))
            .await;
        assert!(
            matches!(outcome, Some(PushOutcome::Failed(_))),
            "{outcome:?}"
        );

        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_push_does_not_replay_a_notification_after_its_event_is_deleted() {
        let room_id = room_id!("!push:example.org");
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |request| {
            if request.method == "POST" && request.path.contains("/join") {
                Some((200, json!({ "room_id": room_id })))
            } else if request.method == "GET"
                && request.path.contains("/event/")
                && request.path.ends_with("remote-deleted")
            {
                Some((200, json!({
                    "room_id": room_id, "event_id": "$remote-deleted", "type": "m.room.message",
                    "sender": "@writer:example.org", "origin_server_ts": 2, "content": {},
                    "unsigned": { "redacted_because": {
                        "event_id": "$remote-redaction", "type": "m.room.redaction",
                        "sender": "@writer:example.org", "origin_server_ts": 3,
                        "redacts": "$remote-deleted", "content": { "redacts": "$remote-deleted" },
                    } },
                })))
            } else {
                None
            }
        })
        .await;
        active.client.join_room_by_id(room_id).await.unwrap();
        let mut rules = UnreadRules::default();
        rules.defaults.room = MessageLevel::NotifyLoud;
        account.inner.set_unread_rules(rules).await.unwrap();
        let cache = active.client.event_cache().unwrap();
        let cache_handles = cache.room(room_id).await.unwrap();
        let mut feed = active.notifications.subscribe();
        let mut clears = active.pushes.read_elsewhere.subscribe();
        let updates = |event: serde_json::Value| {
            let mut joined = JoinedRoomUpdate::default();
            joined.timeline.events.push(TimelineEvent::from_plaintext(
                Raw::from_json_string(event.to_string()).unwrap(),
            ));
            let mut updates = RoomUpdates::default();
            updates.joined.insert(room_id.to_owned(), joined);
            updates
        };
        let cached_id = event_id!("$deleted").to_owned();
        let remote_id = event_id!("$remote-deleted").to_owned();
        for id in [&cached_id, &remote_id] {
            let message = updates(json!({
                "event_id": id, "type": "m.room.message", "sender": "@writer:example.org",
                "origin_server_ts": 2, "content": { "msgtype": "m.text", "body": "delete this" },
            }));
            cache.handle_room_updates(message.clone()).await.unwrap();
            super::super::notifications::announce(&active, &message).await;
            assert_eq!(feed.try_recv().unwrap().content["body"], "delete this");
        }
        cache
            .handle_room_updates(updates(json!({
                "event_id": "$redaction", "type": "m.room.redaction", "sender": "@writer:example.org",
                "origin_server_ts": 3, "redacts": cached_id, "content": { "redacts": cached_id },
            })))
            .await
            .unwrap();

        for id in [&cached_id, &remote_id] {
            let outcome = active
                .told_already(id, Instant::now() + Duration::from_secs(3))
                .await;
            assert!(
                feed.try_recv().is_err(),
                "the retry repeated the deleted text: {outcome:?}"
            );
            assert_eq!(outcome, Some(PushOutcome::Nothing));
            let clear = clears
                .try_recv()
                .expect("the old notification was withdrawn");
            assert_eq!(clear.event_id.as_deref(), Some(id.as_str()));
            assert_eq!(clear.room_id.as_deref(), Some(room_id.as_str()));
        }

        account.shutdown().await;
        drop((account, active, cache_handles));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
