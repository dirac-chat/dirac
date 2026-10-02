//! End-to-end encryption: recovery of the account's secrets.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RecoverParams {
    /// The recovery key, or the passphrase it was made from.
    pub key: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct EnableRecoveryParams {
    /// A passphrase that recovers the account as well as the key does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub passphrase: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryKey {
    /// Shown to the user once, to keep somewhere safe.
    pub recovery_key: String,
}
