//! The account registry: every account this device is logged in to.

use serde::{Deserialize, Serialize};
#[cfg(feature = "ts")]
use ts_rs::TS;

use crate::{common::ErrorCode, session::SyncState};

/// One account as the switcher shows it. The `accounts` stream is keyed by
/// `account`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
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
    #[cfg_attr(feature = "ts", ts(optional))]
    pub sign_in: Option<String>,
    pub phase: AccountPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub device_id: Option<String>,
    /// The homeserver's base URL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub homeserver: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub avatar_url: Option<String>,
    /// A name the user gave this account on this device.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub label: Option<String>,
    /// Position in the switcher.
    pub order: u32,
    pub sync: SyncState,
    pub unread: UnreadTotals,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub attention: Option<Attention>,
    /// Why the account is shown as ended or unable to start, as this device
    /// noted it when it set that `attention`. None when nothing was noted
    /// for what is shown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub why_ended: Option<WhyEnded>,
    /// Prior generations whose local work belongs to this replacement.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub replaced_sign_ins: Option<Vec<String>>,
    /// Set from the moment the deletion of what this device stored for the
    /// account's sign-in (a sign-out, a removal, a sign-in that failed) is
    /// recorded until all of it is gone. Nothing signs in on the slot, nor
    /// switches to it, meanwhile. The registry sets it, whatever the account
    /// reports.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub cleaning: Option<Cleaning>,
    /// A deletion of the account on its homeserver that was asked for with
    /// this sign-in and whose outcome is not known to be a refusal: written
    /// before the request goes out (or before the provider's page opens),
    /// kept across restarts, and gone once the homeserver refused it, or
    /// with the sign-in. The registry sets it, whatever the account reports.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub deletion: Option<DeletionState>,
}

/// What is known of a deletion of the account on its homeserver
/// (`AccountSummary::deletion`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum DeletionState {
    /// Dirac asked the homeserver, and its answer has not come yet.
    UnderWay,
    /// Dirac asked the homeserver, and no answer said whether it deleted the
    /// account: none came, the app stopped meanwhile, or one that was no
    /// answer of the homeserver's own.
    NotKnown,
    /// The homeserver answered that it deleted the account. What this
    /// device stored for it is being removed (`cleaning`), or, when that
    /// removal could not be recorded, waits for `account.finishDeletion`.
    Confirmed,
    /// The provider's page that deletes accounts was opened for it: Dirac
    /// cannot know whether the account was deleted there.
    OnProviderPage,
}

/// A slot whose sign-in is being deleted from this device.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Cleaning {
    /// The slot goes once it is done; otherwise it is a blank login again.
    pub removing: bool,
    /// Under way now. Otherwise it stopped part way and waits to be tried
    /// again (`Attention::TeardownUnfinished`): removing the account
    /// finishes it.
    pub running: bool,
    /// The removal of an account its homeserver answered that it deleted
    /// (`account.deactivate`): nothing of it is to stay, and nothing is
    /// asked of the homeserver for it.
    #[serde(default)]
    pub deleted: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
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

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct UnreadTotals {
    pub notifications: u32,
    pub mentions: u32,
}

/// Why an account wants the user's attention.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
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
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct WhyEnded {
    /// When it was noted: milliseconds since 1970, UTC.
    pub at: u64,
    pub what: WhyEndedWhat,
    /// The homeserver called it a soft logout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub soft_logout: Option<bool>,
    /// A refused renewal of the sign-in came before it.
    pub refresh_refused: bool,
    /// The HTTP status noted for that refused renewal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub refresh_status: Option<u16>,
    /// For a start that failed: the error's code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub error: Option<ErrorCode>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum WhyEndedWhat {
    /// The homeserver refused the session's token.
    TokenRefused,
    /// The account could not start on this device.
    StartFailed,
}

/// How a logout or a removal went.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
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
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct BeginLoginParams {
    /// A token the UI made for the attempt that will sign in on this login,
    /// recorded with it: an `accounts.remove` with `abandonedLogin` and the
    /// same token may end what the attempt left there, and nothing else.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub attempt: Option<String>,
    /// The ended sign-in this attempt can replace after authenticating the
    /// same user. The blank attempt owns its own slot until then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub resume: Option<ResumeLogin>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ResumeLogin {
    pub slot: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub sign_in: Option<String>,
}

/// Confirms a matching session returned by the authentication command.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ConfirmRecoveryParams {
    pub pending: String,
    pub attempt: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct BeginLogin {
    /// The pending account key that the `auth.*` commands then use.
    pub account: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct AccountParams {
    pub account: String,
}

/// Who asks for a removal, and why.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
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
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoveParams {
    pub account: String,
    pub reason: RemoveReason,
    /// The sign-in the UI shows for the account, if it knows one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub sign_in: Option<String>,
    /// For `abandonedLogin`: the attempt's token.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub attempt: Option<String>,
    /// The user was told that whether the account's homeserver deleted it
    /// is not known, and asked to remove it anyway. Without it the removal
    /// of an account whose deletion is not resolved is refused
    /// (`deletionUnresolved`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub deletion_acknowledged: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ReorderParams {
    /// Every account key, in the new order.
    pub accounts: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SetLabelParams {
    pub account: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub label: Option<String>,
}

/// A removed account whose session the homeserver was not told had ended,
/// from a removal the app finished at its start (one that stopped part way
/// before), for the UI to tell the user once.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SessionLeft {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub user_id: Option<String>,
    /// As [`Removed::never_reached`].
    #[serde(default)]
    pub never_reached: bool,
    /// The account was one its homeserver answered that it deleted; what
    /// this device stored for it is gone now.
    #[serde(default)]
    pub deleted: bool,
}

/// The sessions left that the UI told the user about
/// (`app.dismissSessionsLeft`): only these are forgotten, not one the backend
/// noted after the UI read the state.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct DismissSessionsLeft {
    pub told: Vec<SessionLeft>,
}

/// App-level state that is not per account.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct AppState {
    /// The account that was open last on this device.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub last_active: Option<String>,
    /// Sessions left by removals finished at the start, not told to the
    /// user yet: `app.dismissSessionsLeft` forgets them once told.
    #[serde(default)]
    pub sessions_left: Vec<SessionLeft>,
    /// Sign-ins whose stores the backend removed (a sign-out, a removal, a
    /// deletion), in whichever process and tab: what the page kept of each
    /// is to go too. Recorded in the same change that removed the sign-in,
    /// and kept until `app.dismissRetired` names it.
    #[serde(default)]
    pub retired: Vec<RetiredSignIn>,
    /// The users of every account listed now, and every sign-in any of them
    /// runs, is being signed in with or cleaned up: nothing of these is
    /// the page's to delete, whatever account a retired sign-in names.
    #[serde(default)]
    pub listed_users: Vec<String>,
    #[serde(default)]
    pub listed_sign_ins: Vec<String>,
}

/// A sign-in the backend removed (`AppState::retired`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RetiredSignIn {
    /// The account key it was listed under (its MXID).
    pub account: String,
    /// None for a session from before sign-ins had IDs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub sign_in: Option<String>,
}

/// `app.dismissRetired`: the retired sign-ins whose page data is gone.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct DismissRetired {
    pub done: Vec<RetiredSignIn>,
}

/// `account.notePageDeletion`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct NotePageDeletion {
    /// The sign-in the page shows: nothing is recorded for another.
    pub sign_in: String,
    /// True before the provider's page opens; false when it did not open
    /// after all (the user declined, or it could not open), which forgets
    /// what was recorded.
    pub opening: bool,
}

/// `account.deactivate`.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct DeactivateParams {
    /// Also asks the homeserver to erase what the account sent, as far as
    /// it can (the request's `erase`).
    #[serde(default)]
    pub erase: bool,
}

/// How `account.deactivate` ended, when it did not fail. It fails only for
/// what says that nothing was deleted: the homeserver refused the request
/// with a Matrix error and the account's session worked right after
/// (`matrix`), the user gave up when asked (`cancelled`), the deletion could
/// not be recorded before it was sent (and was not sent), or a deletion of
/// the same account is under way already (`conflict`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum Deactivated {
    /// The homeserver answered that it closed the account. Before this
    /// answer, the account's removal from this device was recorded
    /// (`recorded`) and what this device stored for it deleted, as far as
    /// `removed` says; the backend then takes the account off the list by
    /// itself. When the removal could not be recorded, nothing was deleted,
    /// and `account.finishDeletion` tries again; when it was recorded but
    /// not all of it went (`error`, why), what is left goes with
    /// `accounts.remove`, or at the backend's next start. Its session is
    /// not ended (the homeserver ended it), and nothing of it is kept to
    /// end later.
    Closed {
        #[serde(default = "yes")]
        recorded: bool,
        removed: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ts", ts(optional))]
        error: Option<String>,
    },
    /// The homeserver has no such request: its accounts are managed by an
    /// OAuth 2.0 provider, whose page closes them (`devices.accountManagement`,
    /// `deactivate`). Nothing changed.
    NotOffered,
    /// No answer says whether the homeserver closed the account: none came,
    /// or one that is no answer of the homeserver to the request (a
    /// gateway's error, a server error, a body that is not the endpoint's).
    /// `look` is what a look right after found.
    Unknown { look: DeletionLook },
    /// The homeserver answered that it closed the account, but this device
    /// signed in to it again meanwhile: that sign-in stays as it is, and
    /// nothing of it was deleted.
    Replaced,
    /// The homeserver refused the request with an error of its own
    /// (`reason`, its message), and the session still worked when it was
    /// looked at right after. That is not the answer that nothing was done
    /// (a request sent again can be refused while the first one is being
    /// carried out): the deletion stays not known until a later look.
    Refused { reason: String },
}

fn yes() -> bool {
    true
}

/// What a look at an account whose deletion has no clear answer finds
/// (`account.deletionCheck`, and `Deactivated::Unknown`). Only `deleted`
/// says that the account is gone; the others say what was seen, when it
/// was seen.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum DeletionLook {
    /// A deletion of the account is still being sent from this device: its
    /// answer has not come yet.
    UnderWay,
    /// The homeserver answered this device that it deleted the account.
    Deleted,
    /// The account's session worked: the account was still there then. The
    /// homeserver may still be working on a request it got.
    Open,
    /// The homeserver no longer takes this device's session. It ends the
    /// sessions of an account it deletes, and also does for a session that
    /// was signed out or expired: this says nothing about the account.
    SessionEnded,
    /// The homeserver could not be asked.
    Unreachable,
}
