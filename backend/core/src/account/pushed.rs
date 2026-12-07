//! The pushes for the account (see `crate::push`).
//!
//! While the account's sync runs, the sync tells about what it brings, and
//! a push only makes sure that an event it names is told even if the sync
//! takes it in silently (the first sync of a run; `notifications::Told`).
//! Otherwise the push fetches the event itself with the SDK's notification
//! client, which in one process with the sync takes the sync's turn at the
//! keys while the sync is stopped (or waits for the running one), and the
//! event is judged by this device's rules (`notifications::notice`), never
//! by the homeserver's push rules. What notifies goes out on the same feed
//! as the sync's notifications.
//!
//! An event that cannot be read in time is told as unread, at the level a
//! message of the room has (`notice_unreadable`), and kept: once a key of
//! its room arrives (with a later push, or the sync), it is read and told
//! again with what it says, which replaces the first notification.

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use dirac_protocol::{BackendError, push::ReadElsewhere};
use futures_util::{StreamExt, pin_mut};
use matrix_sdk::{
    deserialized_responses::{TimelineEvent, TimelineEventKind},
    ruma::{OwnedEventId, OwnedRoomId, events::AnySyncTimelineEvent, serde::Raw},
};
use matrix_sdk_ui::{
    notification_client::{
        NotificationClient, NotificationProcessSetup, NotificationStatus, RawNotificationEvent,
    },
    sync_service::State,
};
use tokio::sync::broadcast::{self, error::RecvError};

use super::{
    Active,
    notifications::{notice, notice_unreadable, tell},
};
use crate::{
    conn::Emitter,
    error::Result,
    push::{Push, PushOutcome},
};

/// How many events told unread are kept to tell again, the newest.
const UNREAD_KEPT: usize = 64;

/// How long one push may take, all told: the notification client bounds
/// each of its steps, this bounds them together.
const PUSH_PATIENCE: Duration = Duration::from_secs(40);

const ENCRYPTED: &str = "m.room.encrypted";

pub(crate) struct Pushes {
    /// Held while a push is handled, one at a time; with the client that
    /// fetches their events, made for the first.
    turn: tokio::sync::Mutex<Option<Arc<NotificationClient>>>,
    read_elsewhere: broadcast::Sender<ReadElsewhere>,
    seq: AtomicU64,
    /// Events told unread, with their room, to tell again once readable.
    unread: Mutex<Vec<(OwnedRoomId, Raw<AnySyncTimelineEvent>)>>,
}

impl Default for Pushes {
    fn default() -> Self {
        Self {
            turn: Default::default(),
            read_elsewhere: broadcast::channel(8).0,
            seq: AtomicU64::new(0),
            unread: Default::default(),
        }
    }
}

impl Pushes {
    fn keep_unread(&self, room_id: OwnedRoomId, raw: Raw<AnySyncTimelineEvent>) {
        let mut unread = self.unread.lock().unwrap();
        let id = raw.get_field::<OwnedEventId>("event_id").ok().flatten();
        unread.retain(|(_, kept)| kept.get_field::<OwnedEventId>("event_id").ok().flatten() != id);
        unread.push((room_id, raw));
        let over = unread.len().saturating_sub(UNREAD_KEPT);
        unread.drain(..over);
    }

    /// Takes out the events kept of the rooms `of` accepts.
    fn take_unread(
        &self,
        of: impl Fn(&OwnedRoomId) -> bool,
    ) -> Vec<(OwnedRoomId, Raw<AnySyncTimelineEvent>)> {
        let mut unread = self.unread.lock().unwrap();
        let (taken, kept) = std::mem::take(&mut *unread)
            .into_iter()
            .partition(|(room, _)| of(room));
        *unread = kept;
        taken
    }
}

fn told(told: bool) -> PushOutcome {
    if told {
        PushOutcome::Notified
    } else {
        PushOutcome::Nothing
    }
}

fn failed(what: &str, error: impl std::fmt::Display) -> PushOutcome {
    tracing::warn!(%error, "{what}");
    PushOutcome::Failed(BackendError::internal(format!("{what}: {error}")))
}

impl Active {
    /// Handles a push for the account; see the module.
    pub(crate) async fn handle_push(self: &Arc<Self>, push: &Push) -> PushOutcome {
        self.pusher.pushed();
        let Some(event_id) = &push.event_id else {
            // A push of the count alone: once it is zero, everything was
            // read, here or elsewhere.
            if push.unread == Some(0) {
                self.read_elsewhere(None);
                return PushOutcome::Cleared;
            }
            return PushOutcome::Nothing;
        };
        let Ok(event_id) = OwnedEventId::try_from(event_id.as_str()) else {
            return PushOutcome::Failed(BackendError::bad_request("not an event ID"));
        };
        let Some(Ok(room_id)) = push.room_id.as_deref().map(OwnedRoomId::try_from) else {
            return PushOutcome::Failed(BackendError::bad_request(
                "a push for an event names its room",
            ));
        };
        {
            let mut told = self.told.lock().unwrap();
            if told.was_told(&event_id) {
                return PushOutcome::Nothing;
            }
            // The sync tells about what it brings, unless it brought the
            // event already without telling: then it is told here.
            if matches!(self.sync.state().get(), State::Running) && !told.silent.contains(&event_id)
            {
                told.awaited.insert(event_id);
                return PushOutcome::Syncing;
            }
        }
        match matrix_sdk::timeout::timeout(self.fetch_pushed(&room_id, &event_id), PUSH_PATIENCE)
            .await
        {
            Ok(outcome) => outcome,
            Err(_) => failed("fetching the pushed event", "it took too long"),
        }
    }

    async fn fetch_pushed(
        self: &Arc<Self>,
        room_id: &OwnedRoomId,
        event_id: &OwnedEventId,
    ) -> PushOutcome {
        let mut turn = self.pushes.turn.lock().await;
        // Told by the sync, or an earlier push, while this one waited.
        if self.told.lock().unwrap().was_told(event_id) {
            return PushOutcome::Nothing;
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
                    Err(error) => return failed("setting up the notification client", error),
                }
            }
        };
        let item = match client.get_notification(room_id, event_id).await {
            Ok(NotificationStatus::Event(item)) => item,
            // Redacted, from someone ignored, or gone.
            Ok(_) => return PushOutcome::Nothing,
            Err(error) => return failed("fetching the pushed event", error),
        };
        // An invitation is told by the invitations themselves.
        let RawNotificationEvent::Timeline(raw) = item.raw_event else {
            return PushOutcome::Nothing;
        };
        let Some(room) = self
            .client
            .get_room(room_id)
            .or_else(|| client.get_room(room_id))
        else {
            return PushOutcome::Nothing;
        };
        let event = TimelineEvent::from_plaintext(raw.clone());
        if raw.get_field::<String>("type").ok().flatten().as_deref() == Some(ENCRYPTED) {
            // Kept whether it is told now or not: read later, it may
            // mention the user.
            self.pushes.keep_unread(room_id.clone(), raw);
            let notification = notice_unreadable(self, &room, &event).await;
            return told(notification.is_some_and(|n| tell(self, n, false)));
        }
        let notification = notice(self, &room, &event).await;
        told(notification.is_some_and(|n| tell(self, n, true)))
    }

    /// Tells that the account's notifications were read elsewhere: those of
    /// a room, or with None, all of them.
    fn read_elsewhere(&self, room_id: Option<String>) {
        let seq = self.pushes.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = self
            .pushes
            .read_elsewhere
            .send(ReadElsewhere { room_id, seq });
    }

    pub(super) async fn read_elsewhere_stream(&self, emitter: &Emitter) -> Result<()> {
        emitter.snap(&None::<ReadElsewhere>);
        let mut feed = self.pushes.read_elsewhere.subscribe();
        loop {
            match feed.recv().await {
                Ok(read) => emitter.snap(&Some(read)),
                Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => return Ok(()),
            }
        }
    }
}

/// Reads the events told unread once a key of their room arrives, and
/// tells what they say, for as long as the account runs.
pub(super) async fn unread_task(active: Arc<Active>) {
    let Some(keys) = active.client.encryption().room_keys_received_stream().await else {
        return;
    };
    pin_mut!(keys);
    while let Some(received) = keys.next().await {
        let rooms: Option<Vec<OwnedRoomId>> = received
            .ok()
            .map(|keys| keys.iter().map(|key| key.room_id.clone()).collect());
        // Missed keys could be of any room.
        let pending = active
            .pushes
            .take_unread(|room| rooms.as_ref().is_none_or(|rooms| rooms.contains(room)));
        for (room_id, raw) in pending {
            let Some(room) = active.client.get_room(&room_id) else {
                continue;
            };
            match room.decrypt_event(raw.cast_ref_unchecked(), None).await {
                Ok(event) if !matches!(event.kind, TimelineEventKind::UnableToDecrypt { .. }) => {
                    if let Some(notification) = notice(&active, &room, &event).await {
                        tell(&active, notification, true);
                    }
                }
                _ => active.pushes.keep_unread(room_id, raw),
            }
        }
    }
}
