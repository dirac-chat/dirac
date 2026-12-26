//! Rooms: the `rooms`, `room`, `members`, `typing` and `accountData` streams,
//! and the commands that act on rooms.

use serde::{Deserialize, Serialize};
#[cfg(feature = "ts")]
use ts_rs::TS;

use crate::{
    common::{Json, UserRef},
    timeline::EventSummary,
};

/// One room as the room list shows it. The `rooms` stream is keyed by
/// `roomId` and carries every room the account has not left, invites
/// included. The UI filters, sorts and groups its replica itself.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RoomSummary {
    pub room_id: String,
    /// The computed display name.
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub topic: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub canonical_alias: Option<String>,
    pub membership: Membership,
    /// Listed in the account's `m.direct`.
    pub is_direct: bool,
    /// The users this room is a direct chat with.
    pub direct_targets: Vec<String>,
    /// For a direct chat, the other person: the member who has been joined
    /// longest, else the one who has been a member longest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub dm_partner: Option<String>,
    pub is_space: bool,
    /// The `type` of the create event, for room types other than spaces.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub room_type: Option<String>,
    /// Who invited the account, for invites.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub inviter: Option<UserRef>,
    /// The reason the inviter gave, for invites.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub invite_reason: Option<String>,
    pub heroes: Vec<UserRef>,
    pub joined_count: u32,
    pub invited_count: u32,
    pub encrypted: bool,
    /// Whether the room's encryption is known. While it is not, `encrypted`
    /// is false, but the room may well be encrypted.
    pub encryption_known: bool,
    pub tombstoned: bool,
    /// The room that replaces this one, when it has been upgraded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub successor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub join_rule: Option<String>,
    /// When the room last had activity, in milliseconds since the epoch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    pub recency_ts: Option<u64>,
    /// The latest event worth previewing, local echoes included.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub latest: Option<EventSummary>,
    pub unread: Unread,
    /// The mode the user set for this room; absent means the default applies.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub notification_mode: Option<NotificationMode>,
    pub has_active_call: bool,
    /// The room's call, while one is running.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub call: Option<RoomCall>,
    pub favorite: bool,
    pub low_priority: bool,
}

/// Who is in a room's call, from the members' call membership state.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RoomCall {
    /// The users in the call, each once, the one who joined first first.
    pub participants: Vec<String>,
    /// How many devices are in the call: a user may be in it twice.
    pub devices: u32,
    /// Whether this device of the account is in the call.
    pub mine: bool,
    /// What the members say the call is for, when those who say agree.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub intent: Option<CallIntent>,
    /// Each device in the call, the one that joined first first: a user in
    /// it from two devices is two members.
    #[serde(default)]
    pub members: Vec<CallMember>,
}

/// One device in a room's call.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct CallMember {
    pub user_id: String,
    pub device_id: String,
    /// Whether its membership says it joined for a voice call.
    pub audio_only: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum CallIntent {
    Audio,
    Video,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum Membership {
    Joined,
    Invited,
    Knocked,
    Left,
    Banned,
}

/// What is unread in a room. The backend counts from the events it holds,
/// thread replies included, and applies this device's rules
/// (`notifications.setRules`) on top.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Unread {
    /// Messages after the account's read receipt, whatever the rules say:
    /// whether there is anything to mark as read.
    pub messages: u32,
    /// What the room's count shows: every message that notifies in a room
    /// whose messages are counted, only the pings otherwise; at least one in
    /// a counted room the user marked as unread. Zero in a muted room.
    pub notifications: u32,
    /// Pings: mentions and keywords, and every message that notifies in a
    /// direct chat or in a room set to notify with a sound. Zero in a muted
    /// room.
    pub mentions: u32,
    /// The rules mute the room: it shows nothing unread.
    pub muted: bool,
    /// The room is set to ignore its messages and nothing in it pings: what
    /// is unread shows in the room's own row only, not in its spaces, the
    /// tabs, collapsed sections or the tab icon.
    pub local: bool,
    /// As the homeserver counted them. Blind to encrypted content, and
    /// blind to whether this device counts a message.
    pub server: ServerUnread,
    /// The user marked the room as unread.
    pub marked_unread: bool,
    /// The room shows as unread (v1.9.3's predicate): something counted,
    /// something unread by the rules, or the newest message of the room's
    /// own timeline unread. False in a muted room.
    pub dot: bool,
    /// `dot` without the manual unread mark: the room holds something
    /// unread. What the Inbox's Mark as Read goes by.
    pub activity: bool,
    /// Changes whenever the messages this device counts as unread in the
    /// room change, or how they read: a list of them is fetched again then.
    pub listed: u32,
    /// What this says is not this run's count of the room yet: it is the
    /// room's record from the last run, or what the SDK counted before the
    /// room was counted. It shows, but nothing reads the room on its say
    /// (a room opened marks itself read only once this is false).
    #[serde(default)]
    pub provisional: bool,
    /// The room is not counted yet: for a moment at a start, until its record
    /// from the last run is read or, where the first sync came before that or
    /// there is none, until this run counts it. The rest of this is empty
    /// then, or a guess, and no answer: a page that shows a count of the room
    /// already goes on with it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<bool>"))]
    pub uncounted: bool,
    /// The highest `seq` of the room's notifications (`Notification::seq`)
    /// that this state takes in: read here, every one of them is read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    pub told: Option<u64>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ServerUnread {
    /// Absent until the homeserver gives the count: a homeserver that gives
    /// none (Synapse over sliding sync) never counted anything, which is
    /// not the same as counting nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub notifications: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub highlights: Option<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum NotificationMode {
    All,
    MentionsAndKeywords,
    Mute,
}

/// The `room` stream: what an open room needs beyond its summary.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RoomDetails {
    pub summary: RoomSummary,
    pub alt_aliases: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub version: Option<String>,
    pub creators: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub predecessor: Option<String>,
    /// The last event of the predecessor, where its creation event names one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub predecessor_event_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub history_visibility: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub guest_access: Option<String>,
    /// The content of `m.room.power_levels` as the room has it, also an empty
    /// one. Absent where the room has no such event, or, with
    /// `powerLevelsUnread`, where it is not known whether it has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub power_levels: Option<Json>,
    /// The room's state has not arrived, or could not be read.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(as = "Option<bool>", optional))]
    pub power_levels_unread: bool,
    /// The account's own power level, with the specification's defaults;
    /// absent for a room creator with unlimited power.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    pub own_power_level: Option<i64>,
    pub pinned_event_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub fully_read_event_id: Option<String>,
    /// The receipt stands in until the fully-read marker can be placed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(as = "Option<bool>", optional))]
    pub fully_read_pending: bool,
    pub members_loaded: bool,
}

/// One member of a room. The `members` stream is keyed by `userId`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub user_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub avatar_url: Option<String>,
    pub membership: Membership,
    /// Absent for a room creator with unlimited power.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    pub power_level: Option<i64>,
    /// The name does not say who this is: another member who is in the room,
    /// invited or asking to join has the same one or one that looks the same
    /// (`same_name`), or it looks like a user ID.
    pub name_ambiguous: bool,
    /// For those who share a name: the first of them by user ID, the same
    /// for each, so that the others are found by it. Absent where nobody
    /// else has the name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub same_name: Option<String>,
    pub ignored: bool,
    /// Who set the membership, when it was someone other than the member:
    /// for a member who left, the one who removed them (a kick, as long as
    /// the membership says left).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub changed_by: Option<String>,
    /// When the membership was set: the time of its event on the homeserver,
    /// in milliseconds. Absent where only an invitation's stripped state is
    /// known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    pub membership_ts: Option<u64>,
}

/// When a user last spoke in a room, and when the account last mentioned
/// them there in a message it sent, as far as this device knows: what
/// orders the room's suggestions for a mention. Times are the events' on
/// the homeserver, in milliseconds. Kept on the device only.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct UserRecency {
    pub user_id: String,
    /// Their latest message, sticker or poll.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    pub spoke: Option<u64>,
    /// The account's latest sent message whose `m.mentions` names them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    pub mentioned: Option<u64>,
}

/// One state event of a room. The `roomState` stream carries every event of
/// one type and is keyed by `stateKey`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RoomStateEvent {
    pub state_key: String,
    /// Absent for the stripped state of a room the account is invited to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub event_id: Option<String>,
    pub sender: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    pub ts: Option<u64>,
    pub content: Json,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RoomStateParams {
    pub room_id: String,
    /// The event type.
    #[serde(rename = "type")]
    pub event_type: String,
}

/// A joined space and the rooms it lists. The `spaces` stream is keyed by
/// `roomId`. The UI derives the tree, parents and orphans from these.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SpaceNode {
    pub room_id: String,
    /// Every child the space lists with at least one server to reach it
    /// through, joined or not.
    pub children: Vec<SpaceChild>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SpaceChild {
    pub room_id: String,
    pub via: Vec<String>,
    /// The `order` the space gives the child, for sorting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub order: Option<String>,
    pub suggested: bool,
    /// When the child was added, in milliseconds since the epoch.
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub ts: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct WarmParams {
    pub room_id: String,
    /// What the timeline will be opened with; see `TimelineParams`.
    #[serde(default)]
    pub show_hidden: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct MarkRoomReadParams {
    pub room_id: String,
    /// Send a private read receipt instead of a public one.
    #[serde(default)]
    pub private: bool,
    /// Mark the room's own timeline read, up to its latest event, whatever
    /// its threads hold: what marking a whole list of rooms read does. A
    /// single room is marked read with its threads too.
    #[serde(default)]
    pub main_only: bool,
    /// Leave the room's manual unread mark as it is, as the Inbox's Mark as
    /// Read does; otherwise marking the room read clears it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(as = "Option<bool>", optional))]
    pub keep_marked_unread: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct MarkRoomsReadParams {
    pub room_ids: Vec<String>,
    pub private: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RoomParams {
    pub room_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct AccountDataParams {
    /// The event type.
    #[serde(rename = "type")]
    pub event_type: String,
    /// Per-room account data when set, global otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub room_id: Option<String>,
    /// Hold the first value back until the first sync response of this run
    /// has been applied, so it is never what the device stored before (which
    /// can lag writes of the previous run). Nothing is sent while the
    /// homeserver cannot be reached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub after_sync: Option<bool>,
}

/// `account.listData` and the `accountDataEvents` stream: the account data
/// this device holds, of the account or of one room or space.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ListAccountDataParams {
    /// A room's or a space's account data when set, the account's global
    /// account data otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub room_id: Option<String>,
}

/// One account data event: its type and its content.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct AccountDataEntry {
    #[serde(rename = "type")]
    pub event_type: String,
    pub content: Json,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SetAccountDataParams {
    #[serde(rename = "type")]
    pub event_type: String,
    pub content: Json,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub room_id: Option<String>,
}

/// A list the user arranges, kept in the account data.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum ArrangedList {
    /// The spaces and folders of spaces on the rail.
    Spaces,
    /// The rooms pinned in the room lists.
    PinnedRooms,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum ArrangedPlace {
    /// Off the list.
    Out,
    /// On the list: at its end, or where it is already.
    On,
    /// Right before or after another one, wherever that is: in its folder,
    /// if it is in one.
    Before {
        other: String,
    },
    After {
        other: String,
    },
    /// At the end of a folder.
    Into {
        folder: String,
    },
    /// Into a new folder with the ID `folder`, after `other`, which it takes
    /// the place of.
    Together {
        other: String,
        folder: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ArrangeParams {
    pub list: ArrangedList,
    /// The room, the space or the folder that is moved.
    pub item: String,
    pub to: ArrangedPlace,
    /// Spaces that show after those of the list without being on it, in
    /// their order. They are put on it, so that they stay where they are.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(as = "Option<Vec<String>>", optional))]
    pub loose: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct JoinParams {
    pub id_or_alias: String,
    #[serde(default)]
    pub via: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RoomIdResult {
    pub room_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct CreateRoomParams {
    /// The body of `POST /createRoom`, passed through as it is.
    pub request: Json,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct MemberActionParams {
    pub room_id: String,
    pub user_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub reason: Option<String>,
}

/// What an invite did besides inviting.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct InviteResult {
    /// What became of the keys of the room's encrypted history, when the
    /// invite was to share them; absent when the room's history is not for
    /// new members.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub history: Option<HistoryShare>,
}

/// What became of the keys of a room's encrypted history sent to a user, by
/// `room.invite` or `room.shareHistory`. Only `sent` and `noKeys` are done;
/// `room.shareHistory` tries the others again, but for `tooLate`, and has what
/// became of keys that waited (`identityReplaced`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(tag = "t", rename_all = "camelCase")]
#[cfg_attr(feature = "ts", ts(export))]
pub enum HistoryShare {
    /// The homeserver took the keys for this many of the user's devices,
    /// never zero. Whether a device got them, nothing says.
    Sent { devices: u32 },
    /// This device holds no keys to the room's history: there were none to
    /// share.
    NoKeys,
    /// The keys went to `devices` of the user's devices, then sending stopped
    /// (`error`, why).
    SentInPart { devices: u32, error: String },
    /// Nothing was sent: why ("none of their devices can receive the keys",
    /// "the user is neither invited to nor in the room", ...).
    Failed { error: String },
    /// The user verified this person by hand, and they have another identity
    /// since: nothing was sent. The keys go by themselves once the person is
    /// verified again or their verification given up
    /// (`user.giveUpVerification`); `heldHistory` has for whom they wait.
    IdentityReplaced,
    /// Nothing was sent, and nothing can be any more: the user joined the room
    /// more than a day ago, and no device of theirs takes the keys now.
    TooLate,
}

/// Somebody whose keys of a room's history waited for the user's word on their
/// identity (`heldHistory`), and where they stand: `identityReplaced` while
/// they wait, `failed` or `sentInPart` between two tries once the user
/// decided, `tooLate` for a while where that came too late. Once the keys went
/// the person is no longer listed.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct HeldHistory {
    pub user_id: String,
    pub share: HistoryShare,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct MemberParams {
    pub room_id: String,
    pub user_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SetStateParams {
    pub room_id: String,
    #[serde(rename = "type")]
    pub event_type: String,
    pub state_key: String,
    pub content: Json,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SetPinnedParams {
    pub room_id: String,
    pub event_id: String,
    pub pinned: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct EventIdResult {
    pub event_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct EventAtParams {
    pub room_id: String,
    /// Milliseconds since the Unix epoch.
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub ts: u64,
    /// Which events the timeline shows a row for, by the user's settings:
    /// the event found is one of them. Without it, the settings' defaults.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub rows: Option<RowRule>,
}

/// Which events a timeline shows a row for, by the user's settings.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RowRule {
    /// Events normally left out are shown too.
    #[serde(default)]
    pub show_hidden: bool,
    /// Joins, leaves, invites, kicks and bans are left out.
    #[serde(default)]
    pub hide_membership: bool,
    /// Display name and avatar changes are left out.
    #[serde(default)]
    pub hide_profile: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct GetStateParams {
    pub room_id: String,
    #[serde(rename = "type")]
    pub event_type: String,
    /// One event when set, every event of the type otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub state_key: Option<String>,
    /// Fails, rather than answer from what this device has stored, when the
    /// homeserver cannot be asked for state of a type it does not sync: for
    /// a caller that must not take "none could be read" for "there is none".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub complete: Option<bool>,
}

/// The state of one type of many rooms, asked of the homeserver in a few
/// requests rather than one per room. Fails when any room's could not be
/// read: for a caller that must not take "none could be read" for "there is
/// none". Only for types the sync leaves out.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct GetStatesParams {
    pub room_ids: Vec<String>,
    #[serde(rename = "type")]
    pub event_type: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RoomStates {
    pub room_id: String,
    /// Every event of the type, as the homeserver sends them.
    pub events: Vec<Json>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct UserParams {
    pub user_id: String,
}

/// People as they are shown together, by the names shown.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct NamesSharedParams {
    /// The room whose members they are among, if they are.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub room_id: Option<String>,
    pub people: Vec<UserRef>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct UsersParams {
    pub user_ids: Vec<String>,
}

/// Where the account has met a user, as far as this device knows. Members
/// of large rooms load lazily, so a room can be missing from either list.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct UserRooms {
    /// The joined rooms the user is in as well.
    pub shared: Vec<String>,
    /// The joined rooms the user is banned from.
    pub banned_in: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct TypingParams {
    pub room_id: String,
    pub typing: bool,
}

/// The users typing in one room, without the account itself.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RoomTyping {
    pub room_id: String,
    pub user_ids: Vec<String>,
}
