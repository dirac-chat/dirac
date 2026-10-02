//! Events the account's push rules say to tell the user about.

use dirac_protocol::notifications::Notification;
use std::time::Duration;

use matrix_sdk::{
    Room,
    deserialized_responses::RawAnySyncOrStrippedTimelineEvent,
    executor::spawn,
    ruma::{OwnedUserId, events::AnySyncTimelineEvent, push::Action, serde::Raw},
    sleep::sleep,
    sync::Notification as SyncNotification,
};
use matrix_sdk_ui::room_list_service::RoomListLoadingState;
use tokio::sync::broadcast::{self, error::RecvError};

use super::Active;
use crate::{conn::Emitter, error::Result};

/// What the SDK found worth a notification in a sync response, on its way
/// to the UIs that listen.
pub(crate) type Feed = broadcast::Sender<Notification>;

pub(crate) fn feed() -> Feed {
    broadcast::channel(32).0
}

/// How often, and how far apart, an event that arrived before its key is
/// tried again.
const KEY_WAIT_TRIES: usize = 10;
const KEY_WAIT_STEP: Duration = Duration::from_secs(1);

/// Passes one notification of the SDK on to the feed.
///
/// The SDK reports an event as it comes with the sync. The key of an
/// encrypted one can arrive a moment later, and an event that cannot be read
/// tells the UI nothing to go by: so such an event is tried again for a
/// while, off the sync's own path, and passed on once it can be read.
pub(crate) async fn deliver(feed: Feed, notification: SyncNotification, room: Room) {
    let Some(mut described) = describe(&notification, &room).await else {
        return;
    };
    let RawAnySyncOrStrippedTimelineEvent::Sync(raw) = notification.event else {
        return;
    };
    if described.event_type != ENCRYPTED {
        // Nobody listening is not an error.
        let _ = feed.send(described);
        return;
    }
    spawn(async move {
        for _ in 0..KEY_WAIT_TRIES {
            sleep(KEY_WAIT_STEP).await;
            if let Some((event_type, content)) = decrypted(&room, &raw).await {
                described.event_type = event_type;
                described.content = content;
                break;
            }
        }
        // Still sealed after all that: the UI is told as much.
        let _ = feed.send(described);
    });
}

const ENCRYPTED: &str = "m.room.encrypted";

/// The type and content of an encrypted event, once this device has its key.
async fn decrypted(
    room: &Room,
    raw: &Raw<AnySyncTimelineEvent>,
) -> Option<(String, serde_json::Value)> {
    #[derive(serde::Deserialize)]
    struct Plain {
        #[serde(rename = "type")]
        event_type: String,
        #[serde(default)]
        content: serde_json::Value,
    }

    let event = room
        .decrypt_event(raw.cast_ref_unchecked(), None)
        .await
        .ok()?;
    let plain: Plain = serde_json::from_str(event.raw().json().get()).ok()?;
    (plain.event_type != ENCRYPTED).then_some((plain.event_type, plain.content))
}

/// Turns what the SDK reports into what the UI is told. Invitations are left
/// out: the room list carries them, with more than an event could say.
async fn describe(notification: &SyncNotification, room: &Room) -> Option<Notification> {
    #[derive(serde::Deserialize)]
    struct Event {
        event_id: String,
        sender: OwnedUserId,
        #[serde(rename = "type")]
        event_type: String,
        #[serde(default)]
        content: serde_json::Value,
    }

    let RawAnySyncOrStrippedTimelineEvent::Sync(raw) = &notification.event else {
        return None;
    };
    if !notification.actions.iter().any(Action::should_notify) {
        return None;
    }
    let event: Event = serde_json::from_str(raw.json().get()).ok()?;
    let sender_name = room
        .get_member_no_sync(&event.sender)
        .await
        .ok()
        .flatten()
        .and_then(|member| member.display_name().map(str::to_owned));

    Some(Notification {
        room_id: room.room_id().to_string(),
        event_id: event.event_id,
        sender: event.sender.to_string(),
        sender_name,
        event_type: event.event_type,
        content: event.content,
        sound: notification
            .actions
            .iter()
            .any(|action| action.sound().is_some()),
        highlight: notification.actions.iter().any(Action::is_highlight),
    })
}

impl Active {
    pub(super) async fn notifications_stream(&self, emitter: &Emitter) -> Result<()> {
        let mut feed = self.notifications.subscribe();
        emitter.snap(&None::<Notification>);
        loop {
            match feed.recv().await {
                Ok(notification) => {
                    // The first sync brings what happened while the app was
                    // closed. The unread counts tell about that; announcing
                    // every event of it would not.
                    let loaded = matches!(
                        self.room_list.loading_state().get(),
                        RoomListLoadingState::Loaded { .. }
                    );
                    if loaded {
                        emitter.snap(&Some(notification));
                    }
                }
                Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => return Ok(()),
            }
        }
    }
}
