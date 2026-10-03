//! Events the account's push rules say to tell the user about.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::Json;

/// One event to notify about. The `notifications` stream carries the latest
/// one: every new value is a new notification, and the value a subscription
/// starts with is `null`, so that nothing is announced twice.
///
/// The homeserver's push rules only say that the event is worth telling
/// about. The UI decides whether to show a notification and what it says:
/// the room may be on screen, and the user's own settings come on top.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Notification {
    pub room_id: String,
    pub event_id: String,
    pub sender: String,
    /// The sender's display name in the room, when the room knows it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sender_name: Option<String>,
    /// The type of the event; `m.room.encrypted` for one this device could
    /// not decrypt.
    #[serde(rename = "type")]
    pub event_type: String,
    /// The content of the event, decrypted. The UI reads it for the rules
    /// that are its own: keywords, names, and how a room is set to notify.
    pub content: Json,
    /// The push rules ask for a sound.
    pub sound: bool,
    /// The push rules mark the event as one that names the user.
    pub highlight: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ListNotificationsParams {
    /// Where to go on from: the `nextToken` of the page before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub from: Option<String>,
    /// How many to ask the homeserver for, 100 at most.
    pub limit: u32,
    /// Only the ones the push rules mark as naming the user.
    #[serde(default)]
    pub only_highlights: bool,
}

/// An event the homeserver's push rules notified about, from its record of
/// them.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ListedNotification {
    pub room_id: String,
    /// Whether the account has read past the event.
    pub read: bool,
    /// When the homeserver made the notification, in milliseconds.
    pub ts: u64,
    pub highlight: bool,
    /// The full event, decrypted where this device has the key.
    pub event: Json,
    /// The sender as the room knows them, when it does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sender_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sender_avatar_url: Option<String>,
}

/// A page of the homeserver's record of notifications, newest first.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct NotificationsPage {
    pub notifications: Vec<ListedNotification>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_token: Option<String>,
}

/// How this device shows unread messages: the part of its notification
/// settings that decides what a room's counts are. The settings themselves
/// are kept by the UI; the backend applies them to the counts in the `rooms`
/// and `accounts` streams, and keeps the last ones it was given for the next
/// start.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UnreadRules {
    /// The level of ordinary messages in rooms that do not set their own.
    pub defaults: LevelDefaults,
    /// Whether mentions and keywords count as pings in rooms that do not
    /// say otherwise.
    pub pings: bool,
    /// The rooms that set something of their own.
    pub rooms: Vec<RoomUnreadRule>,
}

impl Default for UnreadRules {
    fn default() -> Self {
        Self {
            defaults: LevelDefaults {
                dm: MessageLevel::NotifyLoud,
                encrypted_dm: MessageLevel::NotifyLoud,
                room: MessageLevel::ShowUnread,
                encrypted_room: MessageLevel::ShowUnread,
            },
            pings: true,
            rooms: Vec::new(),
        }
    }
}

/// The level of ordinary messages by the kind of room.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LevelDefaults {
    pub dm: MessageLevel,
    pub encrypted_dm: MessageLevel,
    pub room: MessageLevel,
    pub encrypted_room: MessageLevel,
}

/// What an ordinary message (one that does not mention the user) does.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum MessageLevel {
    /// Counted, and a ping: it notifies with a sound.
    NotifyLoud,
    /// Counted: it notifies without a sound. A ping in a direct chat.
    NotifySilent,
    /// Not counted; the room shows as unread.
    ShowUnread,
    /// Not counted; the room shows as unread only where it is listed.
    Ignore,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RoomUnreadRule {
    pub room_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub level: Option<MessageLevel>,
    /// Whether mentions and keywords ping in this room, when it says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pings: Option<bool>,
    /// The room shows nothing unread.
    #[serde(default)]
    pub muted: bool,
}
