//! Events the account's push rules say to tell the user about.

use dirac_protocol::notifications::Notification;
use matrix_sdk::{
    Room,
    deserialized_responses::RawAnySyncOrStrippedTimelineEvent,
    ruma::{OwnedUserId, push::Action},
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

/// Turns what the SDK reports into what the UI is told. Invitations are left
/// out: the room list carries them, with more than an event could say.
pub(crate) async fn describe(notification: &SyncNotification, room: &Room) -> Option<Notification> {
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
