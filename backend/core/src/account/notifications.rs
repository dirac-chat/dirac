//! Events to tell the user about: those of each sync that notify by this
//! device's rules (`matching`), and the homeserver's record of the ones its
//! push rules notified about (the inbox).

use dirac_protocol::{
    BackendError, ErrorCode, RawRequestParams,
    notifications::{ListNotificationsParams, ListedNotification, Notification, NotificationsPage},
};
use std::{sync::Arc, time::Duration};

use matrix_sdk::{
    Room,
    deserialized_responses::TimelineEvent,
    executor::spawn,
    ruma::{OwnedUserId, RoomId, events::AnySyncTimelineEvent, serde::Raw},
    sleep::sleep,
    sync::RoomUpdates,
};
use matrix_sdk_ui::room_list_service::RoomListLoadingState;
use tokio::sync::broadcast::{self, error::RecvError};

use super::{
    Active,
    matching::{self, Me},
    unread::RoomKind,
};
use crate::{conn::Emitter, error::Result};

/// The events found worth a notification, on their way to the UIs that
/// listen.
pub(crate) type Feed = broadcast::Sender<Notification>;

pub(crate) fn feed() -> Feed {
    broadcast::channel(32).0
}

/// How often, and how far apart, an event that arrived before its key is
/// tried again.
const KEY_WAIT_TRIES: usize = 10;
const KEY_WAIT_STEP: Duration = Duration::from_secs(1);

const ENCRYPTED: &str = "m.room.encrypted";

/// The fields of an event a notification needs.
#[derive(serde::Deserialize)]
struct Event {
    event_id: String,
    sender: OwnedUserId,
    #[serde(rename = "type")]
    event_type: String,
    #[serde(default)]
    content: serde_json::Value,
    #[serde(default)]
    unsigned: serde_json::Value,
}

/// Passes the events of a sync that notify by the rules on to the feed.
///
/// The key of an encrypted event can arrive a moment after it: such an
/// event is tried again for a while, off the sync's own path, and passed on
/// once it can be read. One that cannot be read tells the rules nothing, and
/// nobody is told.
pub(crate) async fn announce(active: &Arc<Active>, updates: &RoomUpdates) {
    for (room_id, update) in &updates.joined {
        if update.timeline.events.is_empty() {
            continue;
        }
        let Some(room) = active.client.get_room(room_id) else {
            continue;
        };
        for event in &update.timeline.events {
            let Ok(Some(event_type)) = event.raw().get_field::<String>("type") else {
                continue;
            };
            if event_type != ENCRYPTED {
                if let Some(notification) = notice(active, &room, event).await {
                    let _ = active.notifications.send(notification);
                }
                continue;
            }
            let active = active.clone();
            let room = room.clone();
            let raw = event.raw().clone();
            spawn(async move {
                for _ in 0..KEY_WAIT_TRIES {
                    sleep(KEY_WAIT_STEP).await;
                    if let Ok(event) = room.decrypt_event(raw.cast_ref_unchecked(), None).await {
                        if let Some(notification) = notice(&active, &room, &event).await {
                            let _ = active.notifications.send(notification);
                        }
                        return;
                    }
                }
            });
        }
    }
}

/// What to tell the user about an event, if it notifies by the rules.
async fn notice(active: &Active, room: &Room, event: &TimelineEvent) -> Option<Notification> {
    let parsed: Event = event.raw().deserialize_as_unchecked().ok()?;
    if parsed.sender == active.user_id || parsed.event_type == ENCRYPTED {
        return None;
    }
    if parsed.unsigned.get("redacted_because").is_some() {
        return None;
    }
    // A reply in a thread belongs to the thread, not to the room, unless it
    // replies to a message of its own.
    let relation = parsed.content.get("m.relates_to");
    if relation
        .and_then(|r| r.get("rel_type"))
        .and_then(|t| t.as_str())
        == Some("m.thread")
        && relation
            .and_then(|r| r.get("is_falling_back"))
            .and_then(|f| f.as_bool())
            == Some(true)
    {
        return None;
    }
    let rules = active.rules();
    let name = active.chases.matcher.name(room).await;
    let me = Me {
        user_id: &active.user_id,
        display_name: name.as_deref(),
    };
    let previous = match super::unread::edited(&parsed.content) {
        Some(target) => {
            super::unread::revision_before_edit(
                room,
                &target,
                &parsed.event_id,
                parsed.sender.as_str(),
                event,
            )
            .await
        }
        None => None,
    };
    let traits = matching::traits(
        &parsed.event_type,
        &parsed.content,
        previous.as_ref(),
        &me,
        &rules,
    )?;
    let kind = RoomKind {
        direct: room.is_direct().await.unwrap_or(false),
        encrypted: room.encryption_state().is_encrypted(),
    };
    let effect = matching::effect(&rules, room.room_id(), kind, &traits);
    if !effect.notify {
        return None;
    }
    let sender_name = room
        .get_member_no_sync(&parsed.sender)
        .await
        .ok()
        .flatten()
        .and_then(|member| member.display_name().map(str::to_owned));
    Some(Notification {
        room_id: room.room_id().to_string(),
        event_id: parsed.event_id,
        sender: parsed.sender.to_string(),
        sender_name,
        event_type: parsed.event_type,
        content: parsed.content,
        sound: effect.sound,
        highlight: effect.ping,
        matched: effect.matched,
    })
}

impl Active {
    /// A page of the homeserver's record of notifications.
    pub(super) async fn list_notifications(
        &self,
        params: ListNotificationsParams,
    ) -> Result<NotificationsPage> {
        let mut query = vec![("limit".to_owned(), params.limit.clamp(1, 100).to_string())];
        if let Some(from) = params.from {
            query.push(("from".to_owned(), from));
        }
        if params.only_highlights {
            query.push(("only".to_owned(), "highlight".to_owned()));
        }
        let response = self
            .raw_request(RawRequestParams {
                method: "GET".to_owned(),
                path: "/_matrix/client/v3/notifications".to_owned(),
                query: Some(query),
                body: None,
            })
            .await
            .map_err(|error| {
                // Some homeservers keep no such record at all.
                let missing = error.matrix.as_ref().is_some_and(|m| {
                    m.errcode == "M_UNRECOGNIZED" || (m.status == 404 && m.errcode == "M_NOT_FOUND")
                });
                if missing {
                    BackendError::new(
                        ErrorCode::Unsupported,
                        "the homeserver keeps no list of notifications",
                    )
                } else {
                    error
                }
            })?;

        let mut notifications = Vec::new();
        for item in response["notifications"].as_array().into_iter().flatten() {
            let Some(room_id) = item["room_id"].as_str() else {
                continue;
            };
            // A room the account has left still has its record.
            let Some(room) = RoomId::parse(room_id)
                .ok()
                .and_then(|room_id| self.client.get_room(&room_id))
            else {
                continue;
            };
            let mut event = item["event"].clone();
            if event["type"] == ENCRYPTED
                && let Ok(raw) = serde_json::value::to_raw_value(&event)
            {
                let raw = Raw::<AnySyncTimelineEvent>::from_json(raw);
                if let Ok(read) = room.decrypt_event(raw.cast_ref_unchecked(), None).await
                    && let Ok(read) = serde_json::from_str(read.raw().json().get())
                {
                    event = read;
                }
            }
            let sender = event["sender"]
                .as_str()
                .and_then(|sender| OwnedUserId::try_from(sender).ok());
            let member = match &sender {
                Some(sender) => room.get_member_no_sync(sender).await.ok().flatten(),
                None => None,
            };
            notifications.push(ListedNotification {
                room_id: room_id.to_owned(),
                read: item["read"].as_bool().unwrap_or(false),
                ts: item["ts"].as_u64().unwrap_or(0),
                highlight: item["actions"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|action| action["set_tweak"] == "highlight" && action["value"] != false),
                event,
                sender_name: member
                    .as_ref()
                    .and_then(|member| member.display_name().map(str::to_owned)),
                sender_avatar_url: member
                    .as_ref()
                    .and_then(|member| member.avatar_url().map(|url| url.to_string())),
            });
        }
        Ok(NotificationsPage {
            notifications,
            next_token: response["next_token"].as_str().map(str::to_owned),
        })
    }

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
