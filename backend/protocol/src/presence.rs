//! Presence: whether users are online, idle or away, as their homeservers
//! say, and what the account tells its homeserver about itself.
//!
//! Presence does not come with the sync. The backend asks the homeserver
//! about one user at a time, and only while a UI shows presence: a member
//! list or a profile, in a window that is not hidden. The `presence` stream
//! is that demand. Its subscriptions are the only reason the backend asks,
//! so a UI opens it while presence is on screen and closes it when it is
//! not.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// A user's presence. `unknown` until the homeserver said, and when it
/// keeps no presence for the user or does not show it to the account.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum PresenceState {
    Online,
    Unavailable,
    Offline,
    Unknown,
}

/// What the homeserver last said about a user. The `presence` stream is
/// keyed by `userId`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UserPresence {
    pub user_id: String,
    pub presence: PresenceState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub status_msg: Option<String>,
    /// The homeserver counts the user as using a client right now.
    pub currently_active: bool,
    /// When the user was last active, in milliseconds since the epoch, as
    /// far as the homeserver knows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub last_active_ts: Option<u64>,
    /// When the homeserver said so, in milliseconds since the epoch.
    #[ts(type = "number")]
    pub checked_ts: u64,
    /// The last attempt to ask again failed: this may be out of date.
    pub stale: bool,
}

/// What to keep up to date. A subscription with a room stands for its
/// member list, open on screen: every joined member is asked about, a few
/// at a time, and the stream carries each answer. A subscription with
/// `users` stands for those users shown right now (a profile, the rows of a
/// list that are in view): they are asked about first, and again while they
/// are shown. Users the homeserver has not been asked about yet are left out
/// of the stream until it answers.
#[derive(Clone, Debug, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PresenceParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub room_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<String>>")]
    pub users: Vec<String>,
}

/// What a window showing the account is doing.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum Activity {
    /// Visible, and the user used it lately.
    Active,
    /// Visible, but nobody has touched it for a while.
    Idle,
}

/// A window's part in the account's own presence: a subscription says the
/// window is visible, and how it is used. The account is `online` while any
/// window is active, `unavailable` while windows are visible but idle, and
/// `offline` once no window is visible or open.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OwnPresenceParams {
    pub activity: Activity,
}

/// What the account last told its homeserver about itself.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OwnPresence {
    pub presence: PresenceState,
    /// The homeserver keeps no presence: nobody sees anyone's, and the
    /// backend no longer asks.
    pub disabled: bool,
}
