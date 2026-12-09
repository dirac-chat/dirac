//! The account registry: every account this device is logged in to.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{common::ErrorCode, session::SyncState};

/// One account as the switcher shows it. The `accounts` stream is keyed by
/// `account`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AccountSummary {
    /// The key every stream and command names this account by: its MXID once
    /// logged in, `pending:<slot>` while it is still logging in.
    pub account: String,
    /// Names the account's stores, and on the web its worker. Stable from
    /// before login, never reused after logout.
    pub slot: String,
    /// The sign-in the account runs, or the one being cleaned up: an opaque
    /// ID minted when the homeserver handed the session out, never used for
    /// another. What a view keeps for an account belongs to one sign-in, and
    /// a command or stream that names one (`signIn` on the envelope) is
    /// refused once it is over. None without a session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sign_in: Option<String>,
    pub phase: AccountPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub device_id: Option<String>,
    /// The homeserver's base URL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub homeserver: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub avatar_url: Option<String>,
    /// A name the user gave this account on this device.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub label: Option<String>,
    /// Position in the switcher.
    pub order: u32,
    pub sync: SyncState,
    pub unread: UnreadTotals,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub attention: Option<Attention>,
    /// Why the account is shown as ended or unable to start, as this device
    /// noted it when it set that `attention`. None when nothing was noted
    /// for what is shown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub why_ended: Option<WhyEnded>,
    /// Prior generations whose local work belongs to this replacement.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub replaced_sign_ins: Option<Vec<String>>,
    /// Set from the moment the deletion of what this device stored for the
    /// account's sign-in (a sign-out, a removal, a sign-in that failed) is
    /// recorded until all of it is gone. Nothing signs in on the slot, nor
    /// switches to it, meanwhile. The registry sets it, whatever the account
    /// reports.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cleaning: Option<Cleaning>,
}

/// A slot whose sign-in is being deleted from this device.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Cleaning {
    /// The slot goes once it is done; otherwise it is a blank login again.
    pub removing: bool,
    /// Under way now. Otherwise it stopped part way and waits to be tried
    /// again (`Attention::TeardownUnfinished`): removing the account
    /// finishes it.
    pub running: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum AccountPhase {
    /// Created by `accounts.beginLogin`; no session yet.
    Pending,
    /// A stored session is being restored.
    Restoring,
    /// Logged in.
    Ready,
    /// The stored session could not be restored.
    Failed,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UnreadTotals {
    pub notifications: u32,
    pub mentions: u32,
}

/// Why an account wants the user's attention.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum Attention {
    Verify,
    Recover,
    SoftLogout,
    LoggedOut,
    /// Signing out or removing the account stopped part way: the account is
    /// signed out, but some of what this device stored for it is still
    /// there. Removing the account again finishes it.
    TeardownUnfinished,
    /// Clearing the cache stopped past the point where it could be undone,
    /// and the account could not start again. Its session, keys and send
    /// queue are kept: `account.clearCache` again, or the next start of the
    /// app, finishes the clear and starts it.
    ClearUnfinished,
    /// The account could not start on this device (its stored session could
    /// not be read or restored, its stores could not be opened). Nothing
    /// says its session ended: what the device stored is kept, and the app
    /// tries again at its next start.
    StartFailed,
}

/// Why an account was shown as ended or unable to start: only values the
/// backend chose from fixed lists, never anything a homeserver or an error
/// message said.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WhyEnded {
    /// When it was noted: milliseconds since 1970, UTC.
    pub at: u64,
    pub what: WhyEndedWhat,
    /// The homeserver called it a soft logout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub soft_logout: Option<bool>,
    /// A refused renewal of the sign-in came before it.
    pub refresh_refused: bool,
    /// The HTTP status noted for that refused renewal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub refresh_status: Option<u16>,
    /// For a start that failed: the error's code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<ErrorCode>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum WhyEndedWhat {
    /// The homeserver refused the session's token.
    TokenRefused,
    /// The account could not start on this device.
    StartFailed,
}

/// How a logout or a removal went.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Removed {
    /// False when the homeserver could not be told that this device's
    /// session ended: it may still be listed among the account's devices.
    /// The backend tries again each time it starts.
    pub session_ended: bool,
    /// True when the session can never be ended from this device, and is
    /// not tried again: its homeserver would be reached in cleartext, which
    /// the app refuses. It stays among the account's devices until it is
    /// signed out from another session.
    #[serde(default)]
    pub never_reached: bool,
}

/// `accounts.beginLogin`: a blank login, for one sign-in attempt.
#[derive(Clone, Debug, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BeginLoginParams {
    /// A token the UI made for the attempt that will sign in on this login,
    /// recorded with it: an `accounts.remove` with `abandonedLogin` and the
    /// same token may end what the attempt left there, and nothing else.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub attempt: Option<String>,
    /// The ended sign-in this attempt can replace after authenticating the
    /// same user. The blank attempt owns its own slot until then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub resume: Option<ResumeLogin>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ResumeLogin {
    pub slot: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sign_in: Option<String>,
}

/// Confirms a matching session returned by the authentication command.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmRecoveryParams {
    pub pending: String,
    pub attempt: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BeginLogin {
    /// The pending account key that the `auth.*` commands then use.
    pub account: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AccountParams {
    pub account: String,
}

/// Who asks for a removal, and why.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum RemoveReason {
    /// The user pressed for it (Logout, Log in again, Finish signing out),
    /// for the sign-in named by `sign_in`.
    User,
    /// The user pressed for it on the screen of a session the homeserver
    /// ended: refused unless this backend recorded that the homeserver
    /// refused the token of the sign-in named by `sign_in`.
    SessionEnded,
    /// What a sign-in attempt left on its own login, which the attempt gave
    /// up: only with the token given to `accounts.beginLogin` for it.
    AbandonedLogin,
}

/// `accounts.remove`. An account that is signed in, or was until its
/// session could not be used, is removed only for the reason given, and
/// only when it holds: for `user` and `sessionEnded`, the sign-in the UI
/// shows is the account's; for `abandonedLogin`, the login was begun with
/// the same `attempt` token. Anything else is refused and nothing changes.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoveParams {
    pub account: String,
    pub reason: RemoveReason,
    /// The sign-in the UI shows for the account, if it knows one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sign_in: Option<String>,
    /// For `abandonedLogin`: the attempt's token.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub attempt: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ReorderParams {
    /// Every account key, in the new order.
    pub accounts: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SetLabelParams {
    pub account: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub label: Option<String>,
}

/// A removed account whose session the homeserver was not told had ended,
/// from a removal the app finished at its start (one that stopped part way
/// before), for the UI to tell the user once.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionLeft {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub user_id: Option<String>,
    /// As [`Removed::never_reached`].
    #[serde(default)]
    pub never_reached: bool,
}

/// The sessions left that the UI told the user about
/// (`app.dismissSessionsLeft`): only these are forgotten, not one the backend
/// noted after the UI read the state.
#[derive(Clone, Debug, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DismissSessionsLeft {
    pub told: Vec<SessionLeft>,
}

/// App-level state that is not per account.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AppState {
    /// The account that was open last on this device.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_active: Option<String>,
    /// Sessions left by removals finished at the start, not told to the
    /// user yet: `app.dismissSessionsLeft` forgets them once told.
    #[serde(default)]
    pub sessions_left: Vec<SessionLeft>,
}
