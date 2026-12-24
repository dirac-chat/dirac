//! End-to-end encryption: recovery of the account's secrets, resetting the
//! account's identity, and exporting and importing room keys. The types that
//! carry a key or a passphrase have their `Debug` in `redact.rs`.

use serde::{Deserialize, Serialize};
#[cfg(feature = "ts")]
use ts_rs::TS;

use crate::media::FileRef;

#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RecoverParams {
    /// The recovery key, or the passphrase it was made from.
    pub key: String,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct EnableRecoveryParams {
    /// A passphrase that recovers the account as well as the key does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub passphrase: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RecoveryKey {
    /// Shown to the user once, to keep somewhere safe.
    pub recovery_key: String,
    /// The change of key that brings this key, when it waits to be kept or
    /// dropped: `crypto.keepRecoveryKey` and `crypto.dropRecoveryKey` take
    /// it, and act on no other change.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub change: Option<String>,
}

/// What `crypto.stagedRecoveryKey` returns.
#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct StagedRecoveryKey {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub key: Option<RecoveryKey>,
}

/// A key backup on the homeserver, as `crypto.backupDeletionPlan` read it
/// for the user to confirm deleting, and as `crypto.deleteBackup` takes it
/// back.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct BackupToDelete {
    pub version: String,
    /// Its public key, unpadded base64. A plan always has it; one sent
    /// without it deletes nothing (`changed`, to an `unreadable` plan).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub public_key: Option<String>,
}

/// What `crypto.backupDeletionPlan` read on the homeserver.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum BackupDeletionPlan {
    /// This backup is there, to delete once the user confirms it.
    Delete(BackupToDelete),
    /// This backup is there, but its key is of a kind the backend cannot
    /// read, or malformed: it could not be told apart from another backup of
    /// the same version, so it is not deleted here.
    Unreadable { version: String },
    /// The homeserver has no key backup.
    None,
}

/// What `crypto.deleteBackup` did.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum BackupDeletion {
    /// The confirmed backup is deleted, or was gone already.
    Deleted,
    /// The homeserver's backup is no longer the one confirmed: nothing was
    /// deleted. `now` is what is there now, to confirm again.
    Changed { now: BackupDeletionPlan },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct KeyChangeParams {
    /// The `change` of the `RecoveryKey` the user was shown.
    pub change: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct CancelResetParams {
    /// The `resetId` of the `session` stream the user saw.
    pub reset_id: u64,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ResetIdentityParams {
    /// A passphrase for the new recovery, as `crypto.enableRecovery` takes it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub passphrase: Option<String>,
    /// For the reset the damaged-identity notice offers: done only while
    /// the homeserver still serves an identity that does not validate, as
    /// asked again before anything is replaced (`Session::identity_damaged`);
    /// refused `conflict` otherwise.
    #[serde(default)]
    pub only_if_damaged: bool,
    /// The account's first identity, set up by the user: refused if the
    /// homeserver serves an identity of the account.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub first_setup: Option<bool>,
}

#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ExportKeysParams {
    /// Protects the export; importing it asks for it again.
    pub passphrase: String,
    /// Leave the export in this file instead of the reply: one the apps
    /// reserved for the page (`reserve_file` of `backend/host-tauri`), which
    /// their `save` then writes where the user picks. The export never
    /// reaches the UI then. Fails `not_found` when the host reserved no such
    /// file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub into: Option<FileRef>,
}

#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ExportedKeys {
    /// The export, without `into`: the text of a key export file, in the
    /// format every Matrix client reads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub data: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ImportKeysParams {
    /// The passphrase the export was made with.
    pub passphrase: String,
    /// The key export file, handed to the host.
    pub file: FileRef,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ImportedKeys {
    /// Keys this device did not have, or had in a worse form.
    pub imported: u32,
    /// Every key in the export.
    pub total: u32,
}

/// The `keyBackup` stream: this device's part in the account's backup of room
/// keys on the homeserver.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct KeyBackup {
    pub state: KeyBackupState,
    /// Room keys of this device that are not in the backup yet, as the last
    /// upload or `crypto.backUpKeys` found; 0 once all are in.
    pub waiting: u64,
    /// The last upload failed. It is tried again when new keys arrive.
    pub upload_failed: bool,
    /// How far the first restore of the key backup on this device has come,
    /// or one that was asked for: there from the moment the first one is due
    /// until every key is here, also while a try that failed on its way
    /// waits for the next (0 of 0). What is restored by itself later does not
    /// show here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub restore: Option<RestoreProgress>,
    /// A key backup was restored to its end since this device signed in. It
    /// stays so: a new backup is restored by itself, and the key of a
    /// message that cannot be read is fetched on its own.
    #[serde(default)]
    pub restored: bool,
    /// A Recovery Key is opening the account's recovery now: the backup's
    /// key may still be on its way.
    #[serde(default)]
    pub recovering: bool,
    /// The last restore or check for a restorable backup failed.
    #[serde(default)]
    pub restore_failed: bool,
    /// Counts from a completed restore with unreadable entries.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub restore_partial: Option<PartialBackupRestore>,
    /// Why the last restore or its preflight check failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub restore_error: Option<String>,
    /// Whether the homeserver currently has a backup, once checked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub backup_available: Option<bool>,
    /// An error after a Recovery Key already verified this device.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub recovery_error: Option<String>,
}

/// Entries a complete restore could not import.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct PartialBackupRestore {
    /// Number of entries in the backup.
    pub total: u64,
    /// Number of entries that could not be read.
    pub failed: u64,
}

/// Where this device stands with the key backup.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum KeyBackupState {
    /// Not backing keys up, and not known whether the homeserver has a
    /// backup.
    #[default]
    Unknown,
    /// Making a new backup.
    Creating,
    /// Taking up a backup whose key arrived.
    Enabling,
    /// Taking up again, after a start, the backup used before.
    Resuming,
    /// Backing keys up.
    Enabled,
    /// Fetching every key of a backup this device just took up.
    Downloading,
    /// Turning the backup off.
    Disabling,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RestoreProgress {
    /// Room keys of the backup handled so far.
    pub done: u32,
    /// Room keys the backup holds; 0 while they are being fetched.
    pub total: u32,
}

/// The homeserver's latest key backup.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    /// `null` when the homeserver has no backup.
    pub version: Option<String>,
    /// How many keys it holds.
    pub count: Option<u64>,
    /// Whether the backup key this device holds opens the backup; `null`
    /// when this device holds none, or there is no backup.
    pub key_matches: Option<bool>,
    /// Whether the backup is signed by the account's identity or a verified
    /// device of the account; `null` when there is no backup.
    pub trusted: Option<bool>,
    /// Whether Set Up Message Backup made this backup and stopped before its
    /// key was saved to recovery: setting it up again finishes that.
    pub setup_unfinished: bool,
}

/// What `crypto.backUpKeys` left.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct WaitingKeys {
    /// The room keys of this device that are not in the backup.
    pub waiting: u64,
}

/// What `crypto.restoreBackup` did, counted in room keys.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RestoredBackup {
    /// The room keys the backup holds.
    pub total: u64,
    /// Those this device lacked, or held in a worse form, and took in.
    pub imported: u64,
    /// Those this device held already.
    pub skipped: u64,
    /// Those that could not be read.
    pub failed: u64,
}
