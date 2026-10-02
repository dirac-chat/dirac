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
