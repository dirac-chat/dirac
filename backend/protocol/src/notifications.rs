//! Events to tell the user about, and the rules that decide them.

use serde::{Deserialize, Serialize};
#[cfg(feature = "ts")]
use ts_rs::TS;

use crate::Json;

/// One event to notify about. The `notifications` stream carries the latest
/// one: every new value is a new notification, and the value a subscription
/// starts with is `null`, so that nothing is announced twice.
///
/// An invitation a push brought (while the account does not sync) is one
/// too: `type` `m.room.member`, `content` `{ "membership": "invite" }`,
/// `sender` the user who invited, and `roomName`; it never asks for the
/// message sound (`sound` false).
///
/// The backend matched the event against this device's rules
/// (`notifications.setRules`): the event notifies. The UI decides whether to
/// show it: the room may be on screen, and notifications or their sound may
/// be turned off on this device.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Notification {
    pub room_id: String,
    pub event_id: String,
    pub sender: String,
    /// The sender's display name in the room, when the room knows it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub sender_name: Option<String>,
    /// The type of the event; `m.room.encrypted` for one this device could
    /// not decrypt.
    #[serde(rename = "type")]
    pub event_type: String,
    /// The content of the event, decrypted; for an edit, the edit's own.
    pub content: Json,
    /// The rules ask for a sound.
    pub sound: bool,
    /// The event pings the user: it mentions them, matches a keyword, or
    /// the room sets every message to.
    pub highlight: bool,
    /// What in the event matched, when something did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub matched: Option<Matched>,
    /// When the event was sent (its `origin_server_ts`), in milliseconds
    /// since the epoch, when it says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    pub ts: Option<u64>,
    /// What the timeline would warn about the sender's authenticity, when it
    /// warns: the notification then leaves out what the event says
    /// (`content` is empty), and names only the sender and the room.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub shield: Option<crate::timeline::Shield>,
    /// Rises with every notification the account sends, in this run of the
    /// backend, a notification sent again included. A room whose unread
    /// state says it is read with `told` at or above it has read it
    /// (`Unread::told`): it is old news, whenever it arrives.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    pub seq: Option<u64>,
    /// The room's name as this device knows it, when it does: for a room
    /// this device does not show yet (an invitation, a room joined on
    /// another device), what a notifier names the room by.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub room_name: Option<String>,
    /// What a notification says of the message: its text, what kind of
    /// message it is ("Sent an image"), "Encrypted message" for one this
    /// device cannot read yet, or "New message" where nothing of it is to
    /// be shown. Empty for an invitation.
    #[serde(default)]
    pub text: String,
}

/// The `notifications` stream's parameters.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct NotificationsParams {
    /// This subscriber acknowledges what it takes (`notifications.ack`): a
    /// notifier that keeps a record of what it showed. A push for the
    /// account counts as handled only once such a subscriber acknowledged
    /// what it produced.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub acknowledges: Option<bool>,
}

/// The room and event of a live alert a tab is about to show or play.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct CanDeliverParams {
    pub room_id: String,
    pub event_id: String,
}

/// What a tab may deliver of a live alert now (`notifications.canDeliver`);
/// nothing at all is `null`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Deliverable {
    /// Set when the sender's mentions were blocked since the alert was told:
    /// it goes out as an ordinary message of its room, without what named
    /// the user, and with a sound or without, as such a message does there
    /// now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub ordinary_sound: Option<bool>,
}

/// Which room a window has in front of the user: shown, in focus, and
/// somebody at it.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct InFrontParams {
    /// Names the window among those of the backend.
    pub window: String,
    /// None: no room, or nobody at the window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub room_id: Option<String>,
}

/// What a notifier took for good: notifications by event ID, verification
/// requests by flow ID (among `eventIds`), and `readElsewhere` values by
/// `seq`.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct AckParams {
    #[serde(default)]
    pub event_ids: Vec<String>,
    #[serde(default, rename = "readElsewhere")]
    #[cfg_attr(feature = "ts", ts(type = "number[]"))]
    pub read_elsewhere: Vec<u64>,
}

/// What in an event names the user or matches one of their keywords, as
/// this device's rules see it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Matched {
    /// The kinds that matched and are not turned off for the room; never
    /// empty: where every kind that matched is turned off, nothing is said.
    pub kinds: Vec<MatchKind>,
    /// The keywords found, as the user wrote them in the settings.
    pub keywords: Vec<String>,
}

/// A kind of message that names the user.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum MatchKind {
    /// The user is mentioned by ID: in the event's `m.mentions`, or by a
    /// link to the user where the event has no `m.mentions`.
    UserMention,
    /// The user's display name is written out in the text.
    DisplayName,
    /// The local part of the user's ID is written out in the text.
    Username,
    /// The event mentions the whole room in its `m.mentions`.
    RoomMention,
    /// `@room` is written out in the text.
    AtRoom,
    /// One of the user's keywords is in the text.
    Keyword,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ListNotificationsParams {
    /// Where to go on from: the `nextToken` of the page before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub from: Option<String>,
    /// How many to ask the homeserver for, 100 at most.
    pub limit: u32,
    /// Only the ones the push rules mark as naming the user.
    #[serde(default)]
    pub only_highlights: bool,
}

/// Messages of the homeserver's record of notifications, to be told which
/// of them may still be unread.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct StillUnreadParams {
    pub messages: Vec<NotifiedMessage>,
}

/// A message the homeserver notified about: its room, its own event ID
/// (an edit's own, not the message it edits), and the thread it is a reply
/// in, if any.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct NotifiedMessage {
    pub room_id: String,
    pub event_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub thread_root_id: Option<String>,
    /// When it was sent (its `origin_server_ts`), where the caller has it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    pub sent: Option<u64>,
}

/// An event the homeserver's push rules notified about, from its record of
/// them.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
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
    #[cfg_attr(feature = "ts", ts(optional))]
    pub sender_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub sender_avatar_url: Option<String>,
    /// The event the homeserver notified about, when `event` is another:
    /// the message an edit changed, shown as it reads with the edit. Whether
    /// the notification is still unread is a question about this event.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub notified_event_id: Option<String>,
}

/// A page of the homeserver's record of notifications, newest first.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct NotificationsPage {
    pub notifications: Vec<ListedNotification>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub next_token: Option<String>,
}

/// This device's notification settings: what an event does, by what it is
/// and where it was sent. The UI hands them over; the backend matches events
/// against them for the counts in the `rooms` and `accounts` streams, for the
/// `notifications` stream and for what the timeline marks, and keeps the last
/// ones it was given for the next start.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct UnreadRules {
    /// The level of ordinary messages in rooms that do not set their own.
    pub defaults: LevelDefaults,
    /// The level of each kind of message that names the user, in rooms that
    /// do not set one level for them all.
    #[serde(default)]
    pub specials: SpecialLevels,
    /// Words that make a message special, as the user wrote them.
    #[serde(default)]
    pub keywords: Vec<String>,
    #[serde(default)]
    pub keyword_match: KeywordMatch,
    /// The rooms that set something of their own.
    pub rooms: Vec<RoomUnreadRule>,
    /// The levels are the account's (`settings` stream): the backend goes by
    /// what it knows of those, also while no UI runs, and by the ones given
    /// here only where it knows nothing yet.
    #[serde(default)]
    pub from_settings: bool,
    /// The same for the keywords and how they match, which the account keeps
    /// encrypted.
    #[serde(default)]
    pub keywords_from_settings: bool,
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
            specials: SpecialLevels::default(),
            keywords: Vec::new(),
            keyword_match: KeywordMatch::default(),
            rooms: Vec::new(),
            from_settings: false,
            keywords_from_settings: false,
        }
    }
}

/// The level of each kind of message that names the user.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SpecialLevels {
    pub user_mention: SpecialLevel,
    pub display_name: SpecialLevel,
    pub username: SpecialLevel,
    pub room_mention: SpecialLevel,
    pub at_room: SpecialLevel,
    pub keyword: SpecialLevel,
}

impl Default for SpecialLevels {
    fn default() -> Self {
        Self {
            user_mention: SpecialLevel::NotifyLoud,
            display_name: SpecialLevel::NotifyLoud,
            username: SpecialLevel::NotifyLoud,
            room_mention: SpecialLevel::NotifySilent,
            at_room: SpecialLevel::NotifySilent,
            keyword: SpecialLevel::NotifySilent,
        }
    }
}

/// What a message that names the user does. Every level but `disable`
/// counts it and makes it a ping.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum SpecialLevel {
    /// Only unread: not counted, no ping, no notification.
    Disable,
    /// Counted as a ping, without a notification.
    ShowPing,
    /// A ping that notifies without a sound.
    NotifySilent,
    /// A ping that notifies with a sound.
    NotifyLoud,
}

/// How a keyword is found in the text.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum KeywordMatch {
    /// As a word of its own: not inside a longer word.
    #[default]
    WholeWord,
    /// Anywhere, inside other words too.
    Substring,
}

/// The level of ordinary messages by the kind of room.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct LevelDefaults {
    pub dm: MessageLevel,
    pub encrypted_dm: MessageLevel,
    pub room: MessageLevel,
    pub encrypted_room: MessageLevel,
}

/// What an ordinary message (one that does not mention the user) does.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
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

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RoomUnreadRule {
    pub room_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub level: Option<MessageLevel>,
    /// One level for every kind of message that names the user in this
    /// room, when it sets one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub special: Option<SpecialLevel>,
    /// `@room`, written out or in `m.mentions`, does not make a message
    /// special here.
    #[serde(default)]
    pub suppress_at_room: bool,
    /// The room shows nothing unread and notifies about nothing.
    #[serde(default)]
    pub muted: bool,
}

/// Mutes a room for the account, or unmutes it.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct MuteRoomParams {
    pub room_id: String,
    pub muted: bool,
}

/// Blocks or allows mentions from one user for the account.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SetBlockedMentionParams {
    pub user_id: String,
    pub blocked: bool,
}

/// The users blocked from triggering mentions, highlights, room mentions or
/// keywords for the account, sorted by user ID.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct BlockedMentions {
    pub users: Vec<String>,
}
