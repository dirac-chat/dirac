//! The `timeline` stream and its commands.

use serde::{Deserialize, Serialize};
#[cfg(feature = "ts")]
use ts_rs::TS;

use crate::common::{Json, UserRef};

/// Which timeline of a room. Every timeline command names the timeline it
/// acts on the same way the stream was opened.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum Focus {
    /// The live timeline of the room, without thread replies.
    #[default]
    Live,
    /// The events around one event, for permalinks and jumps.
    #[serde(rename_all = "camelCase")]
    Event { event_id: String },
    /// One thread.
    #[serde(rename_all = "camelCase")]
    Thread { root_id: String },
    /// The room's pinned events.
    Pinned,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct TimelineParams {
    pub room_id: String,
    #[serde(default)]
    pub focus: Focus,
    /// Also include events a room normally hides, such as custom types.
    #[serde(default)]
    pub show_hidden: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TimelineItem {
    Virtual { id: String, v: VirtualItem },
    Event(Box<EventItem>),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum VirtualItem {
    DateDivider {
        #[cfg_attr(feature = "ts", ts(type = "number"))]
        ts: u64,
    },
    ReadMarker,
    TimelineStart,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct EventItem {
    /// Stable and unique within the timeline; survives a local echo becoming
    /// a remote event.
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub event_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub txn_id: Option<String>,
    pub sender: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub sender_profile: Option<UserRef>,
    /// Who shared the keys to this event with the user when they invited
    /// them to the room (MSC4268): the event's authenticity rests on them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub key_forwarder: Option<UserRef>,
    /// Another member of the room has the same display name as the sender.
    #[serde(default)]
    pub sender_name_ambiguous: bool,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub ts: u64,
    pub is_own: bool,
    pub editable: bool,
    pub edited: bool,
    /// What an edited message said before its latest edit, oldest first: its
    /// original content, then the `m.new_content` of each earlier edit by its
    /// sender that this device has. Empty when it was not edited.
    #[serde(default)]
    pub previous_contents: Vec<Json>,
    pub can_reply: bool,
    /// A push rule highlighted this event for the user.
    pub highlighted: bool,
    /// What in the event names the user or matches a keyword, by this
    /// device's rules.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub matched: Option<crate::notifications::Matched>,
    /// Present on local echoes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub send_state: Option<SendState>,
    pub body: EventBody,
    /// In the order the first reaction of each key arrived.
    pub reactions: Vec<ReactionGroup>,
    pub receipts: Vec<Receipt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub in_reply_to: Option<InReplyTo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub thread_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub thread_summary: Option<ThreadSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub shield: Option<Shield>,
    /// Messages are missing just before this one: the room was away for
    /// longer than a sync reaches while it was shown, and kept what it showed.
    /// `timeline.fillGap` with this event loads them.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<bool>"))]
    pub gap_before: bool,
    /// Replies of the thread may be missing just after this one, the newest
    /// loaded: a sync skipped part of the room and brought none of them.
    /// `timeline.fillGap` with this event and `after` loads them.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<bool>"))]
    pub gap_after: bool,
}

/// Where the sending of a local echo stands. Every local echo is in exactly
/// one of these at any moment. `Pending`, `Waiting` and `Retrying` are all
/// "Dirac sends it by itself", and each says since when; only `Failed` asks
/// something of the user.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(tag = "t", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SendState {
    /// Queued, or being sent, with nothing gone wrong. An attachment that is
    /// uploading says how far it got.
    Pending {
        /// When the user sent it, in milliseconds since the epoch.
        #[cfg_attr(feature = "ts", ts(type = "number"))]
        since: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ts", ts(optional))]
        progress: Option<Progress>,
    },
    /// Not sent yet, and nothing is being sent now: it goes by itself later.
    Waiting {
        /// When the user sent it, in milliseconds since the epoch.
        #[cfg_attr(feature = "ts", ts(type = "number"))]
        since: u64,
        reason: SendWaitReason,
        /// When it is tried again at the latest, in milliseconds since the
        /// epoch. Absent when that depends on something else than the time.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
        until: Option<u64>,
        /// Whether it waits for the homeserver to answer sync, which tells
        /// whether the room turned encryption on while this device was
        /// offline, rather than for a pause between tries. It is tried at
        /// `until` anyway.
        for_homeserver: bool,
    },
    /// Being tried again now, after an attempt that failed for `reason`.
    Retrying {
        /// When the user sent it, in milliseconds since the epoch.
        #[cfg_attr(feature = "ts", ts(type = "number"))]
        since: u64,
        reason: SendWaitReason,
    },
    /// Dirac gave up, or needs the user: it waits for `timeline.retry` or
    /// `timeline.cancel`, and holds back what was queued after it in the
    /// room.
    Failed {
        reason: SendFailure,
        /// What the homeserver or the device said.
        error: String,
    },
    Sent,
}

/// Why a message is not sent yet, while Dirac goes on by itself.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum SendWaitReason {
    /// The homeserver, or a proxy in front of it, refused requests for a
    /// while (429 or 503): it limits the rate, or is busy.
    Refused,
    /// The homeserver did not answer in time.
    NoAnswer,
    /// The homeserver could not be reached.
    NoConnection,
    /// The homeserver answered with this HTTP status.
    Status { code: u16 },
    /// This device's storage cannot be read now.
    Storage,
    /// The homeserver could not say whether the room is encrypted.
    EncryptionCheck,
    /// The room must be encrypted, and its encryption is not known here yet.
    /// Nothing goes in plaintext to such a room.
    Encryption,
    /// Something sent earlier in the room did not go out and needs the user.
    Earlier,
    /// Something else that is tried again.
    Unknown,
}

/// Why Dirac gave up on a message, or what it needs the user for.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum SendFailure {
    /// The homeserver takes no file that large.
    TooLarge,
    /// The homeserver does not let the user send this here.
    Forbidden,
    /// The homeserver no longer accepts the account's login.
    SignedOut,
    /// The room must be encrypted, and the homeserver refused to turn its
    /// encryption on: it goes by itself once an administrator does.
    EncryptionRefused,
    /// The room must be encrypted, and the message's file went up
    /// unencrypted before that was known here: it never goes; the file is
    /// attached again.
    Reattach,
    /// The file is no longer on this device.
    FileMissing,
    /// The room is encrypted, and somebody in it whom the user verified by
    /// hand has another identity since: these, then. It goes by itself once
    /// each is verified again or their verification given up
    /// (`user.giveUpVerification`); `replacedPeople` has whom it waits for by
    /// now.
    #[serde(rename_all = "camelCase")]
    IdentityReplaced {
        user_ids: Vec<String>,
    },
    /// It could not be sent for seven days, and goes only when the user sends
    /// it again.
    TooOld,
    /// The homeserver refused it for good, with this HTTP status.
    Refused {
        code: u16,
    },
    Other,
}

/// How far an upload got, in units of the backend's choosing: an encrypted
/// file is larger than the file itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub current: u64,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub total: u64,
}

/// What an event shows. Message-like events carry the raw JSON `content` of
/// their latest edit, because the SDK's typed content drops fields it does
/// not know.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum EventBody {
    #[serde(rename_all = "camelCase")]
    Message {
        event_type: String,
        content: Json,
    },
    #[serde(rename_all = "camelCase")]
    Sticker {
        event_type: String,
        content: Json,
    },
    #[serde(rename_all = "camelCase")]
    Poll {
        event_type: String,
        content: Json,
        poll: PollState,
    },
    /// The end of a poll, where it was sent: the poll it ends shows its
    /// final results there, when this end is the one that counts (see
    /// `PollState::ended_by`).
    #[serde(rename_all = "camelCase")]
    PollEnd {
        event_type: String,
        content: Json,
        /// The event the poll started with.
        poll_event_id: String,
    },
    Redacted {
        /// The reason given by whoever removed the event.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ts", ts(optional))]
        reason: Option<String>,
    },
    /// Unable to decrypt.
    Utd {
        cause: String,
    },
    #[serde(rename_all = "camelCase")]
    Membership {
        user_id: String,
        /// What happened: `joined`, `left`, `banned`, `invited`, `kicked`...
        change: String,
        content: Json,
        /// The member's state before this event, when the server sent it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ts", ts(optional))]
        prev_content: Option<Json>,
    },
    #[serde(rename_all = "camelCase")]
    Profile {
        user_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ts", ts(optional))]
        display_name: Option<Change>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ts", ts(optional))]
        avatar_url: Option<Change>,
    },
    #[serde(rename_all = "camelCase")]
    State {
        event_type: String,
        state_key: String,
        content: Json,
        /// The state before this event, when the server sent it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ts", ts(optional))]
        prev_content: Option<Json>,
    },
    CallInvite,
    #[serde(rename_all = "camelCase")]
    RtcNotification {
        declined_by: Vec<String>,
    },
    /// A custom message-like type, shown only with `showHidden`.
    #[serde(rename_all = "camelCase")]
    Other {
        event_type: String,
        content: Json,
    },
    #[serde(rename_all = "camelCase")]
    FailedToParse {
        event_type: String,
        error: String,
    },
}

/// A value before and after a profile change.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Change {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub old: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub new: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct PollState {
    pub question: String,
    /// `disclosed` or `undisclosed`: an undisclosed poll shows its votes only
    /// once it ended, and never who cast them. A kind not known is
    /// undisclosed.
    pub kind: String,
    pub max_selections: u32,
    pub answers: Vec<PollAnswer>,
    /// How many chose each answer, and who, in the order of the answers.
    /// Empty while an undisclosed poll is open; who chose is never told of an
    /// undisclosed poll.
    pub votes: Vec<PollVotes>,
    /// How many people voted; 0 while an undisclosed poll is open.
    pub voter_count: u32,
    /// The answers the account itself chose.
    pub own_answers: Vec<String>,
    /// How many events referring to the poll, votes perhaps, couldn't be
    /// decrypted; 0 while an undisclosed poll is open.
    pub unreadable: u32,
    /// Reading the votes the homeserver has for the poll failed: those read
    /// so far count.
    pub incomplete: bool,
    /// Whether the account may still change the poll: it made the poll, which
    /// is open, and nobody voted, every vote known.
    pub editable: bool,
    /// When the poll ended: the earliest end sent by its creator or by
    /// someone who may remove it. Ends by anyone else are left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    pub end_ts: Option<u64>,
    /// Who sent the end that counts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub ended_by: Option<String>,
    /// The event of the end that counts; absent while it is this device's
    /// own end the homeserver has not acknowledged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub end_event_id: Option<String>,
    pub has_been_edited: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct PollAnswer {
    pub id: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct PollVotes {
    pub answer_id: String,
    pub count: u32,
    /// Who chose it; empty for an undisclosed poll.
    pub voters: Vec<String>,
}

/// The reactions with one key, and the shortcode a custom emoji (an `mxc://`
/// key) was sent with. Groups come in the order they are shown: the most
/// given first, and equal counts in the order they reached that count.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ReactionGroup {
    pub key: String,
    pub senders: Vec<ReactionSender>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub shortcode: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ReactionSender {
    pub user_id: String,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub ts: u64,
    /// Still on its way to the server.
    pub pending: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub user_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    pub ts: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct InReplyTo {
    pub event_id: String,
    pub event: Embedded,
}

/// An event shown inside another: the target of a reply, the latest reply of
/// a thread.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum Embedded {
    Loading,
    Unavailable,
    Ready { event: Box<EventSummary> },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ThreadSummary {
    pub count: u32,
    pub latest: Embedded,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ThreadsListed {
    /// The stream has every thread of the room.
    pub reached_end: bool,
}

/// One thread of a room. The `threads` stream is keyed by `rootId` and
/// carries the threads of the homeserver's list that were active last, more of
/// them with every `threads.more`, and every thread the room's events show,
/// each with a reply that is not removed. The UI sorts them.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RoomThread {
    pub root_id: String,
    /// The message the thread starts at, as its latest edit reads; absent
    /// while it cannot be loaded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub root: Option<EventSummary>,
    /// The latest reply that is not removed, as its latest edit reads.
    pub latest: EventSummary,
    /// When the thread last had a reply.
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub ts: u64,
    /// What is unread in the thread.
    pub unread: ThreadUnread,
}

/// What is unread in a thread: the room's unread messages that are replies
/// in it, as the room's own count holds them, so that the threads of a room
/// never show more than the room. Nothing in a muted room.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ThreadUnread {
    /// Replies after the account's receipts, whatever the rules say: what
    /// the thread's row counts.
    pub messages: u32,
    /// Its share of the room's `Unread::notifications`.
    pub notifications: u32,
    /// Its share of the room's `Unread::mentions`.
    pub mentions: u32,
}

/// An event reduced to what a preview needs.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct EventSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub event_id: Option<String>,
    pub sender: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub sender_profile: Option<UserRef>,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub ts: u64,
    pub body: EventBody,
    /// A local echo that has not reached the server yet.
    pub local: bool,
    /// A local echo that could not be sent.
    pub failed: bool,
    /// What the timeline warns about the sender's authenticity, for the
    /// latest event of a room (`RoomSummary::latest`): a preview then says
    /// nothing of the event. Absent when it warns of nothing, and in every
    /// other summary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub shield: Option<Shield>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum Shield {
    None,
    /// Sent from a device its owner has not verified.
    Unverified,
    /// Sent from a device that is unknown or was deleted.
    Unsigned,
    /// The sender's identity changed or is not trusted; the authenticity of
    /// the message cannot be guaranteed.
    Insecure,
    /// Not encrypted, in an encrypted room.
    SentInClear,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum Direction {
    Back,
    Forward,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct PaginateParams {
    pub room_id: String,
    #[serde(default)]
    pub focus: Focus,
    /// The Show Hidden Events variant of the timeline.
    pub show_hidden: bool,
    pub dir: Direction,
    pub count: u16,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Paginated {
    /// No more events exist in that direction.
    pub reached_end: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct FillGapParams {
    pub room_id: String,
    #[serde(default)]
    pub focus: Focus,
    /// The Show Hidden Events variant of the timeline.
    pub show_hidden: bool,
    /// The event of the item marked `gapBefore`, or `gapAfter`.
    pub event_id: String,
    /// The gap is the one after the event (`gapAfter`).
    #[serde(default)]
    pub after: bool,
    pub count: u16,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct GapFilled {
    /// The gap is gone: nothing is missing there any more.
    pub closed: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SendParams {
    pub room_id: String,
    #[serde(default)]
    pub focus: Focus,
    /// The Show Hidden Events variant of the timeline.
    pub show_hidden: bool,
    /// The event content, sent as it is.
    pub content: Json,
    /// `m.room.message` when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub event_type: Option<String>,
    /// The event this one replies to. The backend adds the relation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub reply_to: Option<String>,
    /// The transaction ID to queue it under, chosen by the caller so that it
    /// can hand the same message over again after a restart: a second call
    /// with an ID that is still queued queues nothing and answers the same.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub txn_id: Option<String>,
}

/// A raw event whose composer waits for the homeserver.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SendConfirmedParams {
    pub room_id: String,
    #[serde(rename = "eventType")]
    pub event_type: String,
    pub content: Json,
}

/// An attachment, queued like a message: it is in the timeline at once, and
/// uploads and sends in the background, also after a restart.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SendAttachmentParams {
    pub room_id: String,
    #[serde(default)]
    pub focus: Focus,
    /// The Show Hidden Events variant of the timeline.
    pub show_hidden: bool,
    /// The file, as the host took it in. It is sent as it is; in an
    /// encrypted room the backend encrypts it.
    pub file: crate::media::FileRef,
    /// The file's name, and the event's `filename`.
    pub filename: String,
    /// The file's media type, which also decides the kind of message
    /// (`m.image`, `m.video`, `m.audio` or `m.file`).
    pub mime_type: String,
    /// What else the event says: `info` (sizes, blurhash, duration...), a
    /// caption as `body` (with `format` and `formatted_body`), `m.mentions`,
    /// a relation, custom fields. The backend adds the file's address, its
    /// media type and the thumbnail's address and size; it never overwrites
    /// what it adds.
    pub content: Json,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub thumbnail: Option<AttachmentThumbnail>,
    /// The event this one replies to. The backend adds the relation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub reply_to: Option<String>,
    /// The transaction ID to queue it under, chosen by the caller so that it
    /// can hand the same message over again after a restart: a second call
    /// with an ID that is still queued queues nothing and answers the same.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub txn_id: Option<String>,
    /// Uploads the file now instead of keeping it on this device until it
    /// is uploaded, for a file the device cannot keep. Names the upload as
    /// `media.upload`'s `progress` does: the connection hears how far it got
    /// through `uploadProgress` events, and `media.cancelUpload` stops it.
    /// The answer comes once the file is uploaded and the event is queued; a
    /// restart before then loses the file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub direct: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct AttachmentThumbnail {
    pub file: crate::media::FileRef,
    pub mime_type: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Sent {
    /// The transaction ID of the local echo.
    pub txn_id: String,
    /// The room's queue had this message under the transaction ID the caller
    /// chose already (one handed over again after a restart): nothing was
    /// uploaded or queued again.
    #[serde(default)]
    pub already: bool,
}

/// What `timeline.cancel` did.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Cancelled {
    /// False when the message could not be called back: it is being sent or
    /// was sent, and shows as sent once the homeserver has it.
    pub cancelled: bool,
}

/// What `timeline.edit` did, answered once the homeserver has answered.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Edited {
    /// The edit's event ID. Absent when the message was still in the send
    /// queue and was changed there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub event_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct EditParams {
    pub room_id: String,
    #[serde(default)]
    pub focus: Focus,
    /// The Show Hidden Events variant of the timeline.
    pub show_hidden: bool,
    /// The `id` of the timeline item to edit.
    pub item_id: String,
    /// The new `m.room.message` content, without the relation.
    pub content: Json,
    /// The `m.mentions` of the edit itself: whoever the edit should notify,
    /// which is usually only who was not mentioned before. The mentions of
    /// the content when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub mentions: Option<Json>,
    /// A name for this edit, by which `timeline.cancelEdit` cancels it while
    /// it has not been sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub edit_id: Option<String>,
}

/// The parameters of `timeline.cancelEdit`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct CancelEditParams {
    /// The `editId` the edit was started with.
    pub edit_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RedactParams {
    pub room_id: String,
    #[serde(default)]
    pub focus: Focus,
    /// The Show Hidden Events variant of the timeline.
    pub show_hidden: bool,
    pub item_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ReactParams {
    pub room_id: String,
    #[serde(default)]
    pub focus: Focus,
    /// The Show Hidden Events variant of the timeline.
    pub show_hidden: bool,
    pub item_id: String,
    pub key: String,
    /// The shortcode of a custom emoji, sent alongside the key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub shortcode: Option<String>,
    /// The user joined a reaction others gave, by its button under the
    /// event: it counts for less among the emoji the user uses most.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub join: Option<bool>,
}

/// The emoji the user uses most, learned from what the account sends,
/// most used first.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RecentEmoji {
    /// As reactions.
    pub reaction: Vec<EmojiUse>,
    /// In messages.
    pub message: Vec<EmojiUse>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct EmojiUse {
    /// The emoji without variation selectors, or a custom emoji's `mxc://`
    /// address.
    pub key: String,
    /// What a custom emoji was called when it was used.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub shortcode: Option<String>,
}

/// What v1.9.3 kept in the browser of one account's emoji usage, for
/// `emoji.importUsage`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ImportEmojiUsageParams {
    pub entries: Vec<KeptEmojiUsage>,
}

/// One value v1.9.3 kept, by its name after the account's part of the key:
/// a journal (`chat.dirac.emoji_usage.v1.<writer>.<n>`) or `floor`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct KeptEmojiUsage {
    pub name: String,
    /// As v1.9.3 kept it, parsed.
    pub value: Json,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ItemParams {
    pub room_id: String,
    #[serde(default)]
    pub focus: Focus,
    /// The Show Hidden Events variant of the timeline.
    pub show_hidden: bool,
    pub item_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct MarkReadParams {
    pub room_id: String,
    #[serde(default)]
    pub focus: Focus,
    /// The Show Hidden Events variant of the timeline.
    pub show_hidden: bool,
    /// Send a private read receipt instead of a public one.
    #[serde(default)]
    pub private: bool,
    /// The newest event the user has seen: the room is read up to it, and
    /// events after it that the timeline shows stay unread. Events after it
    /// that the timeline has no row for are read with it. Without it the
    /// whole timeline is read (Mark as Read, Escape).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub up_to: Option<String>,
    /// With `up_to`: how long ago it was seen, in milliseconds. A room marked
    /// unread since stays marked, though the read comes only now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    pub seen_ago: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct EventParams {
    pub room_id: String,
    pub event_id: String,
    /// `event.item` only: read the event from the homeserver as it is now
    /// (its latest edit and a redaction applied), not from this device's
    /// copies, which may predate them.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(as = "Option<bool>", optional))]
    pub fresh: bool,
}

/// A page of a room's history to look through for messages that mention the
/// user.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct MentionsParams {
    pub room_id: String,
    /// Also count the user's display name in the room and their user name
    /// where the text has them as whole words.
    #[serde(default)]
    pub names: bool,
    /// Where to go on from: the `end` of the page before. Without it the
    /// page starts at the room's newest event.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub from: Option<String>,
    /// An event an earlier page looked at: the page ends short of it, and
    /// says that it got there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub until: Option<String>,
    /// How many events to ask the homeserver for, 1000 at most. It may
    /// answer with fewer.
    pub limit: u32,
    /// A name for this look, by which `room.stopMentions` stops it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub scan: Option<String>,
}

/// A look through history to stop, by its `scan` name.
/// The events of a room that read differently since the stream started:
/// deleted, or edited.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct EventChanges {
    /// Counts the changes, from a number of the backend's own (`missed` at
    /// first) where the stream started.
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub seq: u64,
    /// The latest changes, oldest first.
    pub recent: Vec<EventChange>,
    /// The count at which changes were last missed: whoever follows reads
    /// everything again when it goes up.
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub missed: u64,
}

/// One event that reads differently, with the count it was seen at.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct EventChange {
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub seq: u64,
    pub event_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct StopMentionsParams {
    pub scan: String,
}

/// What a page of history held for `room.mentions`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Mentions {
    /// The messages of others that mention the user as they read now (with
    /// their latest edit), newest first: those of the page, and those older
    /// than it that one of its edits makes mention the user. Edits are not
    /// listed apart from what they edit. `room.mention` reads one.
    pub found: Vec<FoundMention>,
    /// How many events the page held, short of `until`.
    pub scanned: u32,
    /// How many of them this device could not decrypt.
    pub undecryptable: u32,
    /// The newest event of the page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub newest: Option<String>,
    /// When the oldest event of the page was sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    pub oldest_ts: Option<u64>,
    /// Where the next page goes on from. Absent when the page got to
    /// `until`, and at the start of the room's history: a page may hold
    /// nothing and still have more behind it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub end: Option<String>,
    /// The page got to `until`.
    pub reached: bool,
    /// Events the page deletes or edits that it does not hold, or that are
    /// edits themselves: what was found before may read differently now.
    #[serde(default)]
    pub changed: Vec<String>,
    /// The names that counted besides the user ID: the user's display name in
    /// the room and their user name, with `names`; none without.
    #[serde(default)]
    pub names: Vec<String>,
}

/// A message that mentions the user, where it is in the room.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct FoundMention {
    pub event_id: String,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub ts: u64,
}

/// One message that `room.mentions` found, to read as it is now.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct MentionParams {
    pub room_id: String,
    pub event_id: String,
    /// As for `room.mentions`.
    #[serde(default)]
    pub names: bool,
}

/// The message as a timeline shows it, while it mentions the user; absent
/// once it was deleted, edited not to, or its sender is ignored.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Mention {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub item: Option<EventItem>,
    /// As for the reads of the search index: a card is shown under the
    /// stamp its message was read under only (`SearchStamp`).
    #[serde(default)]
    pub stamp: crate::search::SearchStamp,
    /// The room is not to be shown now: left, or withheld until the search
    /// index applied a redaction. The message may still mention the user;
    /// it is read again under a newer stamp.
    #[serde(default)]
    pub withheld: bool,
}

/// One event of a room, with the focus of the timeline it is shown in, which
/// tells a thread's events from the room's.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ReadersParams {
    pub room_id: String,
    pub event_id: String,
    #[serde(default)]
    pub focus: Focus,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_summary_without_a_shield_reads_and_writes_as_before() {
        let old = json!({
            "sender": "@ana:example.org", "ts": 1,
            "body": { "t": "message", "eventType": "m.room.message", "content": {} },
            "local": false, "failed": false,
        });
        let mut summary: EventSummary = serde_json::from_value(old.clone()).unwrap();
        assert_eq!(summary.shield, None);
        assert_eq!(serde_json::to_value(&summary).unwrap(), old);
        summary.shield = Some(Shield::SentInClear);
        assert_eq!(
            serde_json::to_value(&summary).unwrap()["shield"],
            "sentInClear"
        );
    }
}
