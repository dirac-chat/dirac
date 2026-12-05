//! The account's backup of room keys on the homeserver: what this device
//! does with it, fetching every key it holds, deleting it, and giving
//! recovery a new key.

use dirac_protocol::{
    BackendError, ErrorCode,
    crypto::{
        BackupDeletion, BackupDeletionPlan, BackupInfo, BackupToDelete, EnableRecoveryParams,
        KeyBackup, KeyBackupState, KeyChangeParams, RecoverParams, RecoveryKey, RestoreProgress,
        RestoredBackup,
    },
};
use std::{sync::Arc, time::Duration};

use futures_util::{StreamExt, future, stream::select_all};
use matrix_sdk::{
    encryption::{
        backups::{
            BackupDeletion as SdkDeletion, BackupRestore, BackupState, BackupToDelete as SdkBackup,
            RestoreError, UploadState,
        },
        recovery::RecoveryState,
    },
    ruma::api::{
        client::backup::{delete_backup_version, get_backup_info, get_latest_backup_info},
        error::ErrorKind,
    },
    sleep::sleep,
};

/// The custom value of the state store that holds the version of the backup
/// Set Up Message Backup made and has not saved the key of to recovery yet.
const BACKUP_SETUP: &[u8] = b"dirac.backup_setup";

/// The custom value of the state store that holds the version of the key
/// backup whose every key this device has fetched, by itself or when asked.
const BACKUP_RESTORED: &[u8] = b"dirac.backup_restored";

/// How long the automatic restore waits before it tries again after a
/// failure, at first and at most; the wait doubles with each failure.
const RESTORE_RETRY_FIRST: Duration = Duration::from_secs(30);
const RESTORE_RETRY_MOST: Duration = Duration::from_secs(30 * 60);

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

/// What a look at the key backup by the automatic restore came to.
#[derive(Debug, PartialEq, Eq)]
enum AutoRestore {
    /// Nothing to restore now.
    Idle,
    /// A restore ran: the backup is looked at again at once.
    Again,
    /// The backup could not be read or restored: tried again later.
    Failed,
}

/// Restores each version of the key backup once, in the background, as soon
/// as this device can use it: its key is known and opens the homeserver's
/// current backup, which is trusted. Keys missing after that are fetched one
/// by one, when a message cannot be read. A restore cut short, by a failure
/// or the end of the app, is done again, the next time here.
pub(super) async fn auto_restore_task(active: Arc<Active>) {
    let encryption = active.client.encryption();
    encryption.wait_for_e2ee_initialization_tasks().await;
    let backups = encryption.backups();
    let mut changes = select_all([
        boxed(backups.state_stream().map(|_| ())),
        boxed(encryption.verification_state().map(|_| ())),
    ]);
    let mut retry = RESTORE_RETRY_FIRST;
    loop {
        let wait = match Box::pin(active.restore_new_backup()).await {
            AutoRestore::Again => continue,
            AutoRestore::Idle => {
                retry = RESTORE_RETRY_FIRST;
                None
            }
            AutoRestore::Failed => {
                let wait = retry;
                retry = (retry * 2).min(RESTORE_RETRY_MOST);
                Some(wait)
            }
        };
        let later = async {
            match wait {
                Some(wait) => sleep(wait).await,
                None => future::pending::<()>().await,
            }
        };
        tokio::select! {
            change = changes.next() => {
                if change.is_none() {
                    return;
                }
            }
            () = later => {}
        }
    }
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
        let unfinished = self.unfinished_backup_setup().await?;
        Ok(
            current.map_or_else(BackupInfo::default, |current| BackupInfo {
                setup_unfinished: current.key_matches == Some(true)
                    && unfinished.as_deref() == Some(current.version.as_str()),
                version: Some(current.version),
                count: Some(current.count),
                key_matches: current.key_matches,
                trusted: Some(current.trusted),
            }),
        )
    }

    /// The backup version Set Up Message Backup made and had not saved the
    /// key of to recovery yet, see `BACKUP_SETUP`.
    async fn unfinished_backup_setup(&self) -> Result<Option<String>> {
        let value = self
            .client
            .state_store()
            .get_custom_value(BACKUP_SETUP)
            .await
            .context("reading the unfinished backup setup")?;
        Ok(value.and_then(|value| String::from_utf8(value).ok()))
    }

    /// Whether this device uses the homeserver's current key backup, and
    /// holds the key that opens it.
    async fn holds_current_backup(&self) -> Result<bool> {
        let backups = self.client.encryption().backups();
        backups
            .follow_server()
            .await
            .map_err(IntoBackendError::into_backend_error)?;
        if !backups.are_enabled().await {
            return Ok(false);
        }
        let current = backups
            .current_backup()
            .await
            .map_err(IntoBackendError::into_backend_error)?;
        Ok(current.is_some_and(|current| current.key_matches == Some(true)))
    }

    /// Fetches every room key of the homeserver's current backup, once the
    /// key this device holds is found to open it. One restore runs at a
    /// time; a second call waits for it and fetches again.
    pub(super) async fn restore_backup(&self) -> Result<RestoredBackup> {
        let _restoring = self.restoring.lock().await;
        self.restore_locked().await
    }

    /// The version of the key backup this device restored in full, see
    /// `BACKUP_RESTORED`.
    async fn restored_backup(&self) -> Result<Option<String>> {
        let value = self
            .client
            .state_store()
            .get_custom_value(BACKUP_RESTORED)
            .await
            .context("reading which key backup was restored")?;
        Ok(value.and_then(|value| String::from_utf8(value).ok()))
    }

    /// Restores the homeserver's current key backup in the background,
    /// unless this device restored that version before: only one this
    /// device can use, whose key it holds and whose signature it trusts.
    async fn restore_new_backup(&self) -> AutoRestore {
        let backups = self.client.encryption().backups();
        if backups.state() != BackupState::Enabled {
            return AutoRestore::Idle;
        }
        let current = match backups.current_backup().await {
            Ok(Some(current)) => current,
            Ok(None) => return AutoRestore::Idle,
            Err(error) => {
                tracing::warn!(%error, "could not read the key backup to restore it");
                return AutoRestore::Failed;
            }
        };
        if current.key_matches != Some(true) || !current.trusted {
            return AutoRestore::Idle;
        }
        let _restoring = self.restoring.lock().await;
        // A restore that was asked for may have taken it meanwhile.
        match self.restored_backup().await {
            Ok(restored) if restored.as_deref() == Some(current.version.as_str()) => {
                return AutoRestore::Idle;
            }
            Ok(_) => {}
            Err(error) => {
                tracing::warn!(error = %error.message, "could not read which key backup was restored");
                return AutoRestore::Failed;
            }
        }
        tracing::info!(version = current.version, "restoring the key backup");
        match self.restore_locked().await {
            Ok(restored) => {
                tracing::info!(
                    total = restored.total,
                    imported = restored.imported,
                    failed = restored.failed,
                    "restored the key backup"
                );
                // The backup may have been replaced meanwhile: the new one
                // is looked at in turn. One whose keys could not be read
                // waits for the next start.
                match self.latest_backup_version().await {
                    Ok(Some(latest)) if latest != current.version => AutoRestore::Again,
                    Ok(_) => AutoRestore::Idle,
                    Err(_) => AutoRestore::Failed,
                }
            }
            Err(error) => {
                tracing::warn!(error = %error.message, "could not restore the key backup");
                AutoRestore::Failed
            }
        }
    }

    /// `restore_backup`, under `restoring`. A restore that read the keys of
    /// the version that is still the homeserver's current one afterwards is
    /// remembered, so that it is not done again by itself.
    async fn restore_locked(&self) -> Result<RestoredBackup> {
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
        if let Ok(restore) = &result
            && let Err(error) = self.remember_restore(restore).await
        {
            tracing::warn!(error = %error.message, "could not record the restored key backup");
        }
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

    /// Records a restore as done for its version: one that read some of the
    /// keys, or found none to read, of the version that is still current.
    async fn remember_restore(&self, restore: &BackupRestore) -> Result<()> {
        let read = restore.total == 0 || restore.failed < restore.total;
        if !read || self.latest_backup_version().await?.as_deref() != Some(restore.version.as_str())
        {
            return Ok(());
        }
        self.client
            .state_store()
            .set_custom_value(BACKUP_RESTORED, restore.version.clone().into_bytes())
            .await
            .context("recording the restored key backup")?;
        Ok(())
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
        // Kept already, in another window.
        if self.default_recovery_key().await?.as_deref() == Some(params.change.as_str()) {
            return Ok(());
        }
        self.client
            .encryption()
            .recovery()
            .confirm_key(&params.change)
            .await
            .map_err(key_change_error)
    }

    /// Drops the key of the given change. A reset's new key goes, and the
    /// reset stays recorded: its recovery is still to be set up.
    pub(super) async fn drop_recovery_key(&self, params: KeyChangeParams) -> Result<()> {
        let _resetting = self.resetting.lock().await;
        if self.default_recovery_key().await?.as_deref() == Some(params.change.as_str()) {
            return Err(BackendError::new(
                ErrorCode::Conflict,
                "This Recovery Key was saved in another window, and is the one in use now: keep \
                 the copy you saved.",
            ));
        }
        let reset = self.reset_waiting_for(&params.change).await?;
        self.client
            .encryption()
            .recovery()
            .abandon_key(&params.change)
            .await
            .map_err(key_change_error)?;
        if let Some(reset) = reset {
            self.drop_reset_key(reset).await?;
        }
        Ok(())
    }

    /// Finishes or drops a change of recovery key the last run left half
    /// done, see `crypto.changeRecoveryKey`.
    pub(super) async fn settle_recovery_key_change(&self) {
        let _resetting = self.resetting.lock().await;
        let recovery = self.client.encryption().recovery();
        if let Err(error) = recovery.resume_key_change().await {
            tracing::warn!(%error, "could not settle an interrupted change of recovery key");
        }
    }

    /// The homeserver's key backup, read once, for the user to confirm
    /// deleting it, see `crypto.backupDeletionPlan`.
    pub(super) async fn backup_deletion_plan(&self) -> Result<BackupDeletionPlan> {
        let plan = self
            .client
            .encryption()
            .backups()
            .deletion_plan()
            .await
            .context("could not read the key backup")?;
        Ok(deletion_plan(plan))
    }

    /// Deletes the key backup the user confirmed, and nothing else, see
    /// `crypto.deleteBackup`.
    pub(super) async fn delete_backup(&self, confirmed: BackupToDelete) -> Result<BackupDeletion> {
        let _resetting = self.resetting.lock().await;
        let version = confirmed.version.clone();
        let confirmed = SdkBackup {
            version: confirmed.version,
            public_key: confirmed.public_key,
        };
        let deletion = self
            .client
            .encryption()
            .backups()
            .delete_as_planned(&confirmed)
            .await
            .context("could not delete the key backup")?;
        Ok(match deletion {
            SdkDeletion::Deleted => BackupDeletion::Deleted,
            SdkDeletion::Changed(now) => BackupDeletion::Changed {
                now: deletion_plan(now),
            },
            SdkDeletion::KeyUnreadable => BackupDeletion::Changed {
                now: BackupDeletionPlan::Unreadable { version },
            },
        })
    }

    /// Sets up a new key backup with recovery as it is, see
    /// `crypto.setUpBackup`. A backup this device made already, whose key
    /// did not reach recovery because the last call stopped after making it,
    /// is the one set up: its key is stored with recovery now.
    pub(super) async fn set_up_backup(&self, params: RecoverParams) -> Result<()> {
        let _resetting = self.resetting.lock().await;
        let encryption = self.client.encryption();
        let store = encryption
            .secret_storage()
            .open_secret_store(&params.key)
            .await
            .map_err(|error| recovery_error(error.into()))?;
        if !self.holds_current_backup().await? {
            encryption
                .recovery()
                .enable_backup()
                .await
                .map_err(recovery_error)?;
        }
        // Until its key is saved to recovery, the backup's version is
        // recorded, so Settings offers to finish this also after the dialog
        // closed or Dirac restarted.
        let state_store = self.client.state_store();
        let version = encryption
            .backups()
            .current_backup()
            .await
            .map_err(IntoBackendError::into_backend_error)?
            .map(|current| current.version);
        if let Some(version) = &version {
            state_store
                .set_custom_value(BACKUP_SETUP, version.clone().into_bytes())
                .await
                .context("recording the backup setup")?;
        }
        store
            .export_secrets()
            .await
            .map_err(|error| recovery_error(error.into()))?;
        state_store
            .remove_custom_value(BACKUP_SETUP)
            .await
            .context("ending the backup setup")?;
        Ok(())
    }
}

/// The protocol's plan for the SDK's read of the homeserver's backup.
fn deletion_plan(backup: Option<SdkBackup>) -> BackupDeletionPlan {
    match backup {
        Some(SdkBackup {
            version,
            public_key: Some(public_key),
        }) => BackupDeletionPlan::Delete(BackupToDelete {
            version,
            public_key: Some(public_key),
        }),
        Some(SdkBackup {
            version,
            public_key: None,
        }) => BackupDeletionPlan::Unreadable { version },
        None => BackupDeletionPlan::None,
    }
}
