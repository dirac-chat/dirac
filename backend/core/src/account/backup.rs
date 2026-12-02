//! The account's backup of room keys on the homeserver: what this device
//! does with it, fetching every key it holds, and turning recovery off or
//! giving it a new key.

use dirac_protocol::{
    BackendError,
    crypto::{
        BackupInfo, EnableRecoveryParams, KeyBackup, KeyBackupState, RecoveryKey, RestoreProgress,
        RestoredBackup,
    },
};
use futures_util::{StreamExt, stream::select_all};
use matrix_sdk::{
    encryption::{
        backups::{BackupState, UploadState},
        recovery::{RecoveryError, RecoveryState},
    },
    ruma::api::{
        client::backup::{delete_backup_version, get_latest_backup_info},
        error::ErrorKind,
    },
};

use super::{Active, crypto::recovery_error};
use crate::{
    conn::Emitter,
    error::{Context, IntoBackendError, Result},
    util::boxed,
};

fn backup_state(state: BackupState) -> KeyBackupState {
    match state {
        BackupState::Unknown => KeyBackupState::Unknown,
        BackupState::Creating => KeyBackupState::Creating,
        BackupState::Enabling => KeyBackupState::Enabling,
        BackupState::Resuming => KeyBackupState::Resuming,
        BackupState::Enabled => KeyBackupState::Enabled,
        BackupState::Downloading => KeyBackupState::Downloading,
        BackupState::Disabling => KeyBackupState::Disabling,
    }
}

/// What the upload task last said, as the stream shows it.
#[derive(Default)]
struct Upload {
    waiting: u64,
    failed: bool,
}

impl Upload {
    fn update(&mut self, state: &UploadState) {
        match state {
            UploadState::Uploading(counts) => {
                self.waiting = counts.total.saturating_sub(counts.backed_up) as u64;
                self.failed = false;
            }
            UploadState::Done => {
                self.waiting = 0;
                self.failed = false;
            }
            // Keys that failed to go up still wait.
            UploadState::Error => self.failed = true,
            UploadState::Idle => {}
        }
    }
}

enum Change {
    Upload(UploadState),
    Other,
}

impl Active {
    pub(super) async fn key_backup_stream(&self, emitter: &Emitter) -> Result<()> {
        let backups = self.client.encryption().backups();
        // The upload task's state, starting with the current one.
        let uploads = backups
            .wait_for_steady_state()
            .subscribe_to_progress()
            .filter_map(|state| async move { state.ok().map(Change::Upload) });
        let mut changes = select_all([
            boxed(uploads),
            boxed(backups.state_stream().map(|_| Change::Other)),
            boxed(self.restore.subscribe().map(|_| Change::Other)),
        ]);
        let mut upload = Upload::default();
        let mut last = None;
        loop {
            let value = KeyBackup {
                state: backup_state(backups.state()),
                waiting: upload.waiting,
                upload_failed: upload.failed,
                restore: self.restore.get(),
            };
            if last.as_ref() != Some(&value) {
                emitter.snap(&value);
                last = Some(value);
            }
            match changes.next().await {
                Some(Change::Upload(state)) => upload.update(&state),
                Some(Change::Other) => {}
                None => return Ok(()),
            }
        }
    }

    /// The version of the homeserver's current key backup, if it has one.
    pub(super) async fn latest_backup_version(&self) -> Result<Option<String>> {
        match self
            .client
            .send(get_latest_backup_info::v3::Request::new())
            .await
        {
            Ok(info) => Ok(Some(info.version)),
            Err(error) if error.client_api_error_kind() == Some(&ErrorKind::NotFound) => Ok(None),
            Err(error) => Err(error.into_backend_error()).context("asking for the key backup"),
        }
    }

    /// Deletes a version of the key backup; one already gone is fine.
    pub(super) async fn delete_backup_version(&self, version: String) -> Result<()> {
        match self
            .client
            .send(delete_backup_version::v3::Request::new(version))
            .await
        {
            Ok(_) => Ok(()),
            Err(error) if error.client_api_error_kind() == Some(&ErrorKind::NotFound) => Ok(()),
            Err(error) => Err(error.into_backend_error()).context("deleting the old key backup"),
        }
    }

    pub(super) async fn backup_info(&self) -> Result<BackupInfo> {
        // A backup another client deleted or replaced is no longer shown as
        // this device's.
        if let Err(error) = self.client.encryption().backups().follow_server().await {
            tracing::warn!(%error, "could not compare the backup with the server's");
        }
        match self
            .client
            .send(get_latest_backup_info::v3::Request::new())
            .await
        {
            Ok(info) => Ok(BackupInfo {
                version: Some(info.version),
                count: Some(info.count.into()),
            }),
            Err(error) if error.client_api_error_kind() == Some(&ErrorKind::NotFound) => {
                Ok(BackupInfo::default())
            }
            Err(error) => Err(error.into_backend_error()),
        }
    }

    /// Fetches the keys of every encrypted room the account is in from the
    /// backup, a room at a time. One restore runs at a time; a second call
    /// waits for it and goes through the rooms again, which costs little.
    pub(super) async fn restore_backup(&self) -> Result<RestoredBackup> {
        let _restoring = self.restoring.lock().await;
        let backups = self.client.encryption().backups();
        backups
            .follow_server()
            .await
            .map_err(IntoBackendError::into_backend_error)?;
        if backups.state() != BackupState::Enabled {
            return Err(BackendError::bad_request(
                "this device does not use the key backup",
            ));
        }
        let mut rooms = Vec::new();
        for room in self.client.joined_rooms() {
            if room
                .latest_encryption_state()
                .await
                .is_ok_and(|state| state.is_encrypted())
            {
                rooms.push(room.room_id().to_owned());
            }
        }
        let total = rooms.len() as u32;
        let progress = |done| {
            self.restore.set(Some(RestoreProgress { done, total }));
        };
        progress(0);
        let result = async {
            for (done, room_id) in rooms.iter().enumerate() {
                match backups.download_room_keys_for_room(room_id).await {
                    Ok(()) => {}
                    // A room the backup has no keys for.
                    Err(error) if error.client_api_error_kind() == Some(&ErrorKind::NotFound) => {}
                    Err(error) => {
                        return Err(error.into_backend_error())
                            .context("fetching keys from the backup");
                    }
                }
                progress(done as u32 + 1);
            }
            Ok(RestoredBackup { rooms: total })
        }
        .await;
        self.restore.set(None);
        result
    }

    /// Gives recovery a new key. Only a device that holds every secret can
    /// store them again under the new key.
    pub(super) async fn change_recovery_key(
        &self,
        params: EnableRecoveryParams,
    ) -> Result<RecoveryKey> {
        let _resetting = self.resetting.lock().await;
        let recovery = self.client.encryption().recovery();
        if recovery.state() != RecoveryState::Enabled {
            return Err(BackendError::bad_request(
                "recovery is not set up, or this device has not opened it",
            ));
        }
        // The key in use keeps working until the user kept the new one.
        let staged = recovery
            .stage_key(params.passphrase.as_deref())
            .await
            .map_err(recovery_error)?;
        *self.new_recovery_key.lock().unwrap() = Some(staged.key_id.clone());
        Ok(RecoveryKey {
            recovery_key: staged.recovery_key.clone(),
        })
    }

    /// Puts the key `change_recovery_key` made in place of the old one.
    pub(super) async fn keep_recovery_key(&self) -> Result<()> {
        let _resetting = self.resetting.lock().await;
        let Some(key_id) = self.new_recovery_key.lock().unwrap().clone() else {
            return Err(BackendError::bad_request("no new recovery key is waiting"));
        };
        let recovery = self.client.encryption().recovery();
        match recovery.confirm_key(&key_id).await {
            Ok(()) => {}
            Err(RecoveryError::NoKeyChange) => {
                *self.new_recovery_key.lock().unwrap() = None;
                return Err(BackendError::bad_request("no new recovery key is waiting"));
            }
            Err(error) => return Err(recovery_error(error)),
        }
        *self.new_recovery_key.lock().unwrap() = None;
        Ok(())
    }

    /// Drops the key `change_recovery_key` made.
    pub(super) async fn drop_recovery_key(&self) -> Result<()> {
        let _resetting = self.resetting.lock().await;
        let Some(key_id) = self.new_recovery_key.lock().unwrap().clone() else {
            return Ok(());
        };
        match self
            .client
            .encryption()
            .recovery()
            .abandon_key(&key_id)
            .await
        {
            Ok(()) | Err(RecoveryError::NoKeyChange) => {}
            Err(error) => return Err(recovery_error(error)),
        }
        *self.new_recovery_key.lock().unwrap() = None;
        Ok(())
    }

    /// Whether this device holds every key of the account's identity while
    /// the homeserver has no key backup.
    async fn identity_held_without_backup(&self) -> Result<bool> {
        let encryption = self.client.encryption();
        let identity_held = encryption
            .cross_signing_status()
            .await
            .is_some_and(|status| status.is_complete());
        Ok(identity_held
            && !encryption
                .backups()
                .fetch_exists_on_server()
                .await
                .map_err(IntoBackendError::into_backend_error)?)
    }

    /// Finishes or drops a change of recovery key the last run left half
    /// done, see `crypto.changeRecoveryKey`, and finishes turning recovery
    /// off.
    pub(super) async fn settle_recovery_key_change(&self) {
        let _resetting = self.resetting.lock().await;
        let recovery = self.client.encryption().recovery();
        if let Err(error) = recovery.resume_key_change().await {
            tracing::warn!(%error, "could not settle an interrupted change of recovery key");
        }
        if let Err(error) = recovery.resume_disable().await {
            tracing::warn!(%error, "could not finish turning recovery off");
        }
    }

    /// Turns recovery and the key backup off for the account.
    pub(super) async fn disable_recovery(&self) -> Result<()> {
        let _resetting = self.resetting.lock().await;
        let recovery = self.client.encryption().recovery();
        // A turn off that stopped half way is finished, whatever state it
        // left recovery in.
        if recovery.disabling().await.map_err(recovery_error)? {
            return recovery.resume_disable().await.map_err(recovery_error);
        }
        match recovery.state() {
            RecoveryState::Disabled => return Ok(()),
            RecoveryState::Enabled => {}
            // Without a backup on the server, a device that holds the
            // account's identity leaves nothing behind: its recovery is
            // incomplete only for want of a backup key.
            RecoveryState::Incomplete if self.identity_held_without_backup().await? => {}
            // A device without every secret would leave a backup behind that
            // only another device could still open.
            RecoveryState::Incomplete | RecoveryState::Unknown => {
                return Err(BackendError::bad_request(
                    "this device has not opened recovery",
                ));
            }
        }
        recovery.disable().await.map_err(recovery_error)
    }
}
