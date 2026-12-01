//! End-to-end encryption: recovery of the account's secrets, resetting the
//! account's identity, and exporting and importing room keys. The types that
//! carry a key or a passphrase have their `Debug` in `redact.rs`.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::media::FileRef;

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RecoverParams {
    /// The recovery key, or the passphrase it was made from.
    pub key: String,
}

#[derive(Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct EnableRecoveryParams {
    /// A passphrase that recovers the account as well as the key does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub passphrase: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryKey {
    /// Shown to the user once, to keep somewhere safe.
    pub recovery_key: String,
}

#[derive(Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ResetIdentityParams {
    /// A passphrase for the new recovery, as `crypto.enableRecovery` takes it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub passphrase: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ExportKeysParams {
    /// Protects the export; importing it asks for it again.
    pub passphrase: String,
    /// Where to write the export, on hosts with a file system. Without it the
    /// export comes back in the reply.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub path: Option<String>,
    /// Save the export where the user picks in the system's Save dialog,
    /// suggesting this file name, on hosts that offer `saveDialog`. The
    /// export never reaches the UI then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub save_as: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ExportedKeys {
    /// The export, when no path was given: the text of a key export file,
    /// in the format every Matrix client reads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub data: Option<String>,
    /// With `saveAs`: whether the export was saved, or the user closed the
    /// Save dialog.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub saved: Option<bool>,
}

#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ImportKeysParams {
    /// The passphrase the export was made with.
    pub passphrase: String,
    /// The key export file, handed to the host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub file: Option<FileRef>,
    /// The key export file, on hosts with a file system.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub path: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ImportedKeys {
    /// Keys this device did not have, or had in a worse form.
    pub imported: u32,
    /// Every key in the export.
    pub total: u32,
}
