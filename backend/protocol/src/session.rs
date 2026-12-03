//! The `session` stream: one account's connection and encryption state.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub user_id: String,
    pub device_id: String,
    /// The homeserver's base URL.
    pub homeserver: String,
    pub sync: SyncState,
    /// Set while `sync` is `error`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sync_error: Option<String>,
    /// Why the homeserver cannot be reached, while `sync` is `offline` or
    /// `error` and the reason is one the user can act on: its certificate
    /// was refused (`certificate`), or it would be reached in cleartext
    /// (`insecure`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub unreachable: Option<crate::BackendError>,
    /// False until the first sync response has been applied. A room list
    /// rendered before that is a cached one, or empty on a first login.
    pub room_list_loaded: bool,
    /// How many rooms the server says the account has, once known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub room_count: Option<u32>,
    pub recovery: RecoveryState,
    /// Whether a turn off of recovery stopped before it was done, which
    /// `crypto.disableRecovery` finishes.
    #[serde(default)]
    pub recovery_turn_off_unfinished: bool,
    /// Whether this device is verified by the account's own identity.
    pub verified: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SyncState {
    /// Not started, or stopped.
    #[default]
    Idle,
    Running,
    /// Stopped by an error; the backend retries.
    Error,
    /// The server is unreachable; the backend polls until it is back.
    Offline,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum RecoveryState {
    #[default]
    Unknown,
    Enabled,
    Disabled,
    /// Recovery exists on the server but this device lacks some secrets.
    Incomplete,
}
