//! The `session` stream: one account's connection and encryption state.

use serde::{Deserialize, Serialize};
#[cfg(feature = "ts")]
use ts_rs::TS;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub user_id: String,
    pub device_id: String,
    /// The homeserver's base URL.
    pub homeserver: String,
    pub sync: SyncState,
    /// Why the homeserver cannot be reached, while `sync` is `offline` and
    /// the reason is one the user can act on: its certificate was refused
    /// (`certificate`), or it would be reached in cleartext (`insecure`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub unreachable: Option<crate::BackendError>,
    /// True while `sync` is `running` although the homeserver has answered
    /// no sync for a minute: it is busy, refuses requests, or is down behind
    /// a proxy that answers for it. The app is connected, and the backend
    /// keeps asking.
    #[serde(default)]
    pub refused: bool,
    /// False until the first sync response has been applied. A room list
    /// rendered before that is a cached one, or empty on a first login.
    pub room_list_loaded: bool,
    /// How many rooms the server says the account has, once known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub room_count: Option<u32>,
    pub recovery: RecoveryState,
    /// Whether this device is verified, once known: signed by the account's
    /// identity, and that identity is one this device verified. A
    /// replacement identity that signs this device does not verify it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub verified: Option<bool>,
    /// The latest lookup of this device's verification failed.
    #[serde(default)]
    pub verification_error: bool,
    /// `verified` and `verification_error` are the last read of this
    /// sign-in, or none yet, and are being read again. They are shown, but
    /// nothing that acts on this device's verification may act on them
    /// until this clears.
    #[serde(default)]
    pub verification_checking: bool,
    /// Where an identity reset this device started stands, from before its
    /// keys go out until the user kept its new recovery key; none otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub reset_progress: Option<ResetProgress>,
    /// Which reset `resetProgress` is about, for `crypto.cancelReset` to
    /// name: a window that shows an older one cancels nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub reset_id: Option<u64>,
    /// True when an identity this device did not make replaced the one it
    /// had in use, as when the identity was reset on another device: this
    /// device has to be verified again.
    #[serde(default)]
    pub identity_replaced: bool,
    /// True when the homeserver serves this account's cross-signing keys
    /// and they do not validate, so that this device took no identity in:
    /// neither the recovery key nor another device can verify it, only a
    /// reset can. A homeserver that failed to answer leaves it as it was.
    #[serde(default)]
    pub identity_damaged: bool,
    /// True when the homeserver confirmed the account has no identity.
    /// The user can set it up (`crypto.resetIdentity` with `firstSetup`).
    pub identity_missing: bool,
    /// The last reactions, deletions and votes this run gave up on, oldest
    /// first: each was taken out of the queue, and the user is told once.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(as = "Option<Vec<DroppedSend>>", optional))]
    pub dropped: Vec<DroppedSend>,
}

/// Something queued that shows no message of its own and is not sent any more.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct DroppedSend {
    /// Greater than that of any before it, of an earlier run too.
    pub id: u64,
    pub what: DroppedSendKind,
    pub room_id: String,
    /// What was reacted to, to be deleted, or the poll.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub event_id: Option<String>,
    /// The homeserver did not refuse it, but it did not get through for as
    /// long as Dirac tries.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(as = "Option<bool>", optional))]
    pub gave_up: bool,
    /// It was not sent, as somebody in the room has another identity than the
    /// one the user verified.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(as = "Option<bool>", optional))]
    pub identity_replaced: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum DroppedSendKind {
    Reaction,
    Deletion,
    /// A vote in a poll.
    Vote,
    /// The end of a poll.
    PollEnd,
    /// Pinning a message.
    Pin,
    Unpin,
    /// A change to the order of the spaces.
    SpaceOrder,
    /// A change to the rooms pinned in the room lists.
    PinnedRooms,
}

/// Where an identity reset stands, as the homeserver's answers show it.
/// Never decided by one answer that serves the replaced identity: a
/// homeserver may serve that one for a while after it took the new one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum ResetProgress {
    /// The new identity's keys went out, or are about to, and no answer has
    /// served them yet. The backend keeps asking.
    Checking,
    /// This device holds the new identity; its recovery is to be set up,
    /// or its new recovery key kept.
    FinishRecovery,
    /// The homeserver serves an identity this device did not make: this
    /// device has to be verified to go on.
    ChangedElsewhere,
    /// The homeserver refused the new identity, or the reset was canceled
    /// before it took it.
    Refused,
    /// No answer served the new identity, nor another one, for as long as
    /// the device waits for one: the homeserver may never have taken it. The
    /// reset can be canceled, or made again.
    Unconfirmed,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum SyncState {
    /// Not started, or stopped.
    #[default]
    Idle,
    Running,
    /// No connection to the server can be made; the backend polls until it
    /// is back. One that answers, a refusal too, or late, is reachable.
    Offline,
}

/// A time nothing came from the homeserver although the sync ran, or the
/// sync was off: only values from fixed lists, for a report of a fault.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SyncStall {
    /// When it began: milliseconds since 1970, UTC.
    pub at: u64,
    /// How long it lasted, in milliseconds. Without it, it goes on, or went
    /// on when the app ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub lasted: Option<u64>,
    pub sync: SyncStallSync,
    pub doing: SyncStallDoing,
    /// How many requests failed meanwhile.
    pub failed: u32,
    /// How the last of them failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub failure: Option<SyncStallFailure>,
    /// The HTTP status it failed with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub status: Option<u16>,
}

/// Which of an account's syncs stalled.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum SyncStallSync {
    /// The one that brings rooms and messages.
    Rooms,
    /// The one that brings room keys and other devices' requests.
    Encryption,
    Both,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum SyncStallDoing {
    /// It waited for an answer that was overdue.
    Waiting,
    /// It took long to handle an answer.
    Handling,
    /// It was off: the homeserver could not be reached, and no sync had
    /// been answered since.
    Off,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum SyncStallFailure {
    NoAnswer,
    Connection,
    Status,
    Other,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum RecoveryState {
    #[default]
    Unknown,
    Enabled,
    Disabled,
    /// Recovery exists on the server but this device lacks some secrets.
    Incomplete,
}
