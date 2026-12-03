//! The account's backup of room keys on the homeserver: what this device
//! does with it, fetching every key it holds, and turning recovery off or
//! giving it a new key.

use dirac_protocol::{
    BackendError,
    crypto::{
        BackupInfo, DisableRecoveryPlan, EnableRecoveryParams, KeyBackup, KeyBackupState,
        KeyChangeParams, RecoveryKey, RestoreProgress, RestoredBackup,
    },
};
use futures_util::{StreamExt, stream::select_all};
use matrix_sdk::{
    encryption::{
        backups::{BackupState, RestoreError, UploadState},
        recovery::{DisablePlan as SdkDisablePlan, RecoveryState},
    },
    ruma::api::{
        client::backup::{delete_backup_version, get_backup_info, get_latest_backup_info},
        error::ErrorKind,
    },
};

use super::{
    Active,
    crypto::{BackupMark, key_change_error, recovery_error},
};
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

    /// What the homeserver says of a version of the key backup that changes
    /// with every key that reaches it, or `None` if the version is gone.
    pub(super) async fn backup_mark(&self, version: &str) -> Result<Option<BackupMark>> {
        match self
            .client
            .send(get_backup_info::v3::Request::new(version.to_owned()))
            .await
        {
            Ok(info) => Ok(Some(BackupMark {
                etag: info.etag,
                count: info.count.into(),
            })),
            Err(error) if error.client_api_error_kind() == Some(&ErrorKind::NotFound) => Ok(None),
            Err(error) => Err(error.into_backend_error()).context("asking for the old key backup"),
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
        let backups = self.client.encryption().backups();
        if let Err(error) = backups.follow_server().await {
            tracing::warn!(%error, "could not compare the backup with the server's");
        }
        let current = backups
            .current_backup()
            .await
            .map_err(IntoBackendError::into_backend_error)?;
        Ok(
            current.map_or_else(BackupInfo::default, |current| BackupInfo {
                version: Some(current.version),
                count: Some(current.count),
                key_matches: current.key_matches,
                trusted: Some(current.trusted),
            }),
        )
    }

    /// Fetches every room key of the homeserver's current backup, once the
    /// key this device holds is found to open it. One restore runs at a
    /// time; a second call waits for it and fetches again.
    pub(super) async fn restore_backup(&self) -> Result<RestoredBackup> {
        let _restoring = self.restoring.lock().await;
        let backups = self.client.encryption().backups();
        if let Err(error) = backups.follow_server().await {
            tracing::warn!(%error, "could not compare the backup with the server's");
        }
        self.restore
            .set(Some(RestoreProgress { done: 0, total: 0 }));
        // The stream is told about every hundredth of the keys, not each one.
        let last = std::sync::atomic::AtomicUsize::new(0);
        let progress = |done: usize, total: usize| {
            let step = (total / 100).max(1);
            let previous = last.load(std::sync::atomic::Ordering::Relaxed);
            if done == total || done < previous || done - previous >= step {
                last.store(done, std::sync::atomic::Ordering::Relaxed);
                self.restore.set(Some(RestoreProgress {
                    done: done as u32,
                    total: total as u32,
                }));
            }
        };
        let result = backups.restore_current(progress).await;
        self.restore.set(None);
        match result {
            Ok(restore) => Ok(RestoredBackup {
                total: restore.total as u64,
                imported: restore.imported as u64,
                skipped: restore.skipped as u64,
                failed: restore.failed as u64,
            }),
            Err(RestoreError::NoBackup) => Err(BackendError::bad_request(
                "the homeserver has no key backup",
            )),
            Err(RestoreError::NoKey) => Err(BackendError::bad_request(
                "this device holds no key for the key backup; verify it with your recovery key \
                 first",
            )),
            Err(RestoreError::WrongKey) => Err(BackendError::bad_request(
                "the key this device holds does not open the current key backup",
            )),
            Err(RestoreError::Sdk(error)) => {
                Err(error.into_backend_error()).context("fetching keys from the backup")
            }
        }
    }

    /// Gives recovery a new key. Only a device that holds every secret can
    /// store them again under the new key.
    pub(super) async fn change_recovery_key(
        &self,
        params: EnableRecoveryParams,
    ) -> Result<RecoveryKey> {
        let _resetting = self.resetting.lock().await;
        let recovery = self.client.encryption().recovery();
        // The new key of a reset waits beside the old one, and a new change
        // would drop it.
        if self.reset_unfinished.get() {
            return Err(BackendError::bad_request(
                "save the Recovery Key of the identity reset first",
            ));
        }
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
        Ok(RecoveryKey {
            recovery_key: staged.recovery_key.clone(),
            change: Some(staged.key_id.clone()),
        })
    }

    /// Puts the key of the given change in place of the old one; for the new
    /// key of an identity reset, the new identity's recovery.
    pub(super) async fn keep_recovery_key(&self, params: KeyChangeParams) -> Result<()> {
        let _resetting = self.resetting.lock().await;
        if let Some(reset) = self.reset_waiting_for(&params.change).await? {
            return self.acknowledge_reset(reset, &params.change).await;
        }
        self.client
            .encryption()
            .recovery()
            .confirm_key(&params.change)
            .await
            .map_err(key_change_error)
    }

    /// Drops the key of the given change.
    pub(super) async fn drop_recovery_key(&self, params: KeyChangeParams) -> Result<()> {
        let _resetting = self.resetting.lock().await;
        self.client
            .encryption()
            .recovery()
            .abandon_key(&params.change)
            .await
            .map_err(key_change_error)
    }

    /// Whether this device holds every key of the account's identity.
    async fn identity_held(&self) -> bool {
        self.client
            .encryption()
            .cross_signing_status()
            .await
            .is_some_and(|status| status.is_complete())
    }

    /// Finishes or drops a change of recovery key the last run left half
    /// done, see `crypto.changeRecoveryKey`, and finishes turning recovery
    /// off, as the user confirmed then: only while the homeserver has the
    /// backup that turn off was to delete, or none.
    pub(super) async fn settle_recovery_key_change(&self) {
        let _resetting = self.resetting.lock().await;
        let recovery = self.client.encryption().recovery();
        if let Err(error) = recovery.resume_key_change().await {
            tracing::warn!(%error, "could not settle an interrupted change of recovery key");
        }
        if let Err(error) = recovery.resume_disable().await {
            tracing::warn!(%error, "could not finish turning recovery off");
        }
        self.note_turn_off().await;
    }

    /// Shows in the session whether a turn off of recovery stopped before it
    /// was done, so that Settings offers to finish it.
    async fn note_turn_off(&self) {
        match self.client.encryption().recovery().disabling().await {
            Ok(unfinished) => {
                self.turn_off_unfinished.set_if_not_eq(unfinished);
            }
            Err(error) => {
                tracing::warn!(%error, "could not read whether recovery is being turned off")
            }
        }
    }

    /// What `disable_recovery` would do now, decided by the SDK from one read
    /// of the homeserver's backup: the backup it deletes, none when it has
    /// none or recovery is turned off already, and whether it finishes a
    /// turn off that stopped.
    pub(super) async fn disable_recovery_plan(&self) -> Result<DisableRecoveryPlan> {
        let plan = self
            .client
            .encryption()
            .recovery()
            .disable_plan()
            .await
            .map_err(recovery_error)?;
        Ok(DisableRecoveryPlan {
            backup: plan.backup,
            finishing: plan.finishing,
        })
    }

    /// Turns recovery and the key backup off for the account as `plan`, the
    /// one the user confirmed, says: the SDK reads the homeserver's backup
    /// once more and does nothing unless that read decides the same.
    pub(super) async fn disable_recovery(&self, plan: DisableRecoveryPlan) -> Result<()> {
        let _resetting = self.resetting.lock().await;
        let recovery = self.client.encryption().recovery();
        // Finishing a turn off goes on whatever state the first part left
        // recovery in.
        if !plan.finishing {
            match recovery.state() {
                RecoveryState::Disabled | RecoveryState::Enabled => {}
                // Without a backup on the server, which the plan says and the
                // SDK's read checks, a device that holds the account's
                // identity leaves nothing behind: its recovery is incomplete
                // only for want of a backup key.
                RecoveryState::Incomplete
                    if plan.backup.is_none() && self.identity_held().await => {}
                // A device without every secret would leave a backup behind
                // that only another device could still open.
                RecoveryState::Incomplete | RecoveryState::Unknown => {
                    return Err(BackendError::bad_request(
                        "this device has not opened recovery",
                    ));
                }
            }
        }
        let told = SdkDisablePlan {
            backup: plan.backup,
            finishing: plan.finishing,
        };
        let result = recovery
            .disable_as_planned(&told)
            .await
            .map_err(recovery_error);
        self.note_turn_off().await;
        result
    }
}
