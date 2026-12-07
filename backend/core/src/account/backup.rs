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

use eyeball::SharedObservable;
use futures_util::{StreamExt, future, stream::select_all};
use matrix_sdk::{
    encryption::{
        backups::{
            BackupDeletion as SdkDeletion, BackupRestore, BackupState, BackupToDelete as SdkBackup,
            RestoreError, RestorePolicy, UploadState,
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
    Availability(Option<bool>),
}

/// The one restore of the key backup that runs at a time, and the outcome of
/// each, which a request that came while it ran takes as its own.
pub struct Restoring {
    lock: tokio::sync::Mutex<()>,
    done: tokio::sync::watch::Sender<Option<Result<RestoredBackup>>>,
    status: SharedObservable<RestoreStatus>,
    pub(super) recovery_error: SharedObservable<Option<String>>,
    availability_changed: Arc<tokio::sync::Notify>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum RestoreStatus {
    #[default]
    Idle,
    Loading(RestoreProgress),
    Failed,
}

impl Default for Restoring {
    fn default() -> Self {
        Self {
            lock: Default::default(),
            done: tokio::sync::watch::channel(None).0,
            status: SharedObservable::new(RestoreStatus::Idle),
            recovery_error: SharedObservable::new(None),
            availability_changed: Default::default(),
        }
    }
}

impl Restoring {
    fn failed(&self) {
        self.status.set_if_not_eq(RestoreStatus::Failed);
    }

    pub(super) fn check_failed(&self) {
        if let Ok(_lock) = self.lock.try_lock() {
            self.failed();
        }
    }
}

/// What a restore came to, as the protocol says it; whether it may be tried
/// again by itself, when it failed; and whether it was recorded.
struct Run {
    restore: Result<BackupRestore>,
    retry: bool,
    recorded: Result<()>,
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
        let recovery = self.client.encryption().recovery();
        let availability_changed = self.restoring.availability_changed.clone();
        let checks = futures_util::stream::unfold(
            (true, backups.state_stream(), recovery.state_stream()),
            {
                let backups = backups.clone();
                let client = self.client.clone();
                move |(initial, mut states, mut recovery_states)| {
                    let backups = backups.clone();
                    let client = client.clone();
                    let availability_changed = availability_changed.clone();
                    async move {
                        if !initial {
                            let possibly_waiting = backups.state() != BackupState::Enabled
                                && client.encryption().recovery().state()
                                    == RecoveryState::Incomplete;
                            tokio::select! {
                                _ = states.next() => {},
                                _ = recovery_states.next() => {},
                                () = availability_changed.notified() => {},
                                () = sleep(Duration::from_secs(30)), if possibly_waiting => {},
                            }
                        }
                        let available = if backups.state() == BackupState::Enabled {
                            Some(true)
                        } else {
                            backups.fetch_exists_on_server().await.ok()
                        };
                        Some((
                            Change::Availability(available),
                            (false, states, recovery_states),
                        ))
                    }
                }
            },
        );
        let mut changes = select_all([
            boxed(uploads),
            boxed(checks),
            boxed(
                self.restoring
                    .recovery_error
                    .subscribe()
                    .map(|_| Change::Other),
            ),
            boxed(backups.state_stream().map(|_| Change::Other)),
            boxed(self.restoring.status.subscribe().map(|_| Change::Other)),
        ]);
        let mut upload = Upload::default();
        let mut available = None;
        let mut last = None;
        loop {
            let restore = self.restoring.status.get();
            let value = KeyBackup {
                state: backup_state(backups.state()),
                waiting: upload.waiting,
                upload_failed: upload.failed,
                restore: match restore {
                    RestoreStatus::Loading(progress) => Some(progress),
                    _ => None,
                },
                restore_failed: restore == RestoreStatus::Failed,
                backup_available: available,
                recovery_error: self.restoring.recovery_error.get(),
            };
            if last.as_ref() != Some(&value) {
                emitter.snap(&value);
                last = Some(value);
            }
            match changes.next().await {
                Some(Change::Upload(state)) => upload.update(&state),
                Some(Change::Other) => {}
                Some(Change::Availability(value)) => available = value,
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
    /// time: a request made while one runs, asked for or automatic, gets
    /// that one's outcome, and one made after it fetches again.
    pub(super) async fn restore_backup(&self) -> Result<RestoredBackup> {
        let mut done = self.restoring.done.subscribe();
        done.mark_unchanged();
        let Ok(_restoring) = self.restoring.lock.try_lock() else {
            return match done.changed().await {
                Ok(()) => done.borrow().clone().unwrap_or_else(|| {
                    Err(BackendError::internal(
                        "the restore under way ended without an outcome",
                    ))
                }),
                Err(_) => Err(BackendError::internal("the restore under way was dropped")),
            };
        };
        let run = self.run_restore(RestorePolicy::MatchingKey).await;
        if let Err(error) = run.recorded {
            tracing::warn!(error = %error.message, "could not record the restored key backup");
        }
        run.restore.map(|restore| restored_backup(&restore))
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
    /// The SDK checks the version it restores again, as it downloads it.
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
                self.restoring.check_failed();
                return AutoRestore::Failed;
            }
        };
        if current.key_matches != Some(true) || !current.trusted {
            return AutoRestore::Idle;
        }
        let _restoring = self.restoring.lock.lock().await;
        // A restore that was asked for may have taken it meanwhile.
        match self.restored_backup().await {
            Ok(restored) if restored.as_deref() == Some(current.version.as_str()) => {
                return AutoRestore::Idle;
            }
            Ok(_) => {}
            Err(error) => {
                tracing::warn!(error = %error.message, "could not read which key backup was restored");
                self.restoring.failed();
                return AutoRestore::Failed;
            }
        }
        tracing::info!(version = current.version, "restoring the key backup");
        let run = self.run_restore(RestorePolicy::Trusted).await;
        match (run.restore, run.recorded) {
            (Ok(restored), Ok(())) => {
                tracing::info!(
                    total = restored.total,
                    imported = restored.imported,
                    failed = restored.failed,
                    "restored the key backup"
                );
                // The backup may have been replaced meanwhile: the new one
                // is looked at in turn.
                match self.latest_backup_version().await {
                    Ok(Some(latest)) if latest != restored.version => AutoRestore::Again,
                    Ok(_) => AutoRestore::Idle,
                    Err(_) => AutoRestore::Failed,
                }
            }
            (Ok(_), Err(error)) => {
                tracing::warn!(error = %error.message, "could not record the restored key backup");
                AutoRestore::Failed
            }
            // The version changed, the answer was cut, the homeserver or the
            // store failed: what was stored stays, the rest is tried again.
            (Err(error), _) if run.retry => {
                tracing::warn!(error = %error.message, "could not restore the key backup");
                AutoRestore::Failed
            }
            // Nothing this device may restore by itself now.
            (Err(_), _) => AutoRestore::Idle,
        }
    }

    /// Under `restoring`: restores the current backup as `policy` allows,
    /// with progress on the stream, records a restore that went through
    /// every key of its version, and gives the outcome to the requests that
    /// came meanwhile.
    async fn run_restore(&self, policy: RestorePolicy) -> Run {
        let backups = self.client.encryption().backups();
        let status = &self.restoring.status;
        status.set(RestoreStatus::Loading(RestoreProgress::default()));
        if let Err(error) = backups.follow_server().await {
            tracing::warn!(%error, "could not compare the backup with the server's");
        }
        // The stream is told about every hundredth of the keys, not each one.
        let last = std::sync::atomic::AtomicUsize::new(0);
        let progress = |done: usize, total: usize| {
            let step = (total / 100).max(1);
            let previous = last.load(std::sync::atomic::Ordering::Relaxed);
            if done == total || done < previous || done - previous >= step {
                last.store(done, std::sync::atomic::Ordering::Relaxed);
                status.set_if_not_eq(RestoreStatus::Loading(RestoreProgress {
                    done: done as u32,
                    total: total as u32,
                }));
            }
        };
        let restore = backups.restore_current(policy, progress).await;
        let recorded = match &restore {
            Ok(restore) => self.remember_restore(restore).await,
            Err(_) => Ok(()),
        };
        status.set(restore_status(&restore, &recorded));
        let retry = !matches!(
            restore,
            Err(RestoreError::NoBackup
                | RestoreError::NoKey
                | RestoreError::WrongKey
                | RestoreError::Untrusted)
        );
        let restore = restore.map_err(restore_error);
        self.restoring.done.send_replace(Some(
            restore.as_ref().map(restored_backup).map_err(Clone::clone),
        ));
        Run {
            restore,
            retry,
            recorded,
        }
    }

    /// Records a restore as done for its version. Only a restore that went
    /// through every key of the version, as it was checked, comes here: a key
    /// that could not be read stays unreadable, while one the homeserver or
    /// the store failed to give fails the restore.
    async fn remember_restore(&self, restore: &BackupRestore) -> Result<()> {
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
        // A reset's new key whose reset no longer holds its identity, as
        // when another identity was put in use since: it is not made the
        // account's key.
        if self.staged_for_reset(&params.change).await?
            && self.default_recovery_key().await?.as_deref() != Some(params.change.as_str())
        {
            return Err(BackendError::new(
                ErrorCode::Conflict,
                "Your identity changed since this Recovery Key was made, so it was not saved. \
                 Verify this device, then set up recovery again.",
            ));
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
            SdkDeletion::Deleted => {
                self.restoring.availability_changed.notify_one();
                BackupDeletion::Deleted
            }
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

fn restore_status(
    restore: &std::result::Result<BackupRestore, RestoreError>,
    recorded: &Result<()>,
) -> RestoreStatus {
    match (restore, recorded) {
        (Ok(restore), Ok(())) if restore.failed == 0 => RestoreStatus::Idle,
        _ => RestoreStatus::Failed,
    }
}

#[cfg(test)]
#[test]
fn incomplete_restores_keep_the_failure_visible() {
    let restored = BackupRestore::default();
    assert_eq!(restore_status(&Ok(restored), &Ok(())), RestoreStatus::Idle);
    let partial = BackupRestore {
        failed: 1,
        ..BackupRestore::default()
    };
    assert_eq!(restore_status(&Ok(partial), &Ok(())), RestoreStatus::Failed);
    assert_eq!(
        restore_status(&Err(RestoreError::NoKey), &Ok(())),
        RestoreStatus::Failed
    );
    assert_eq!(
        restore_status(
            &Ok(BackupRestore::default()),
            &Err(BackendError::internal("store failed"))
        ),
        RestoreStatus::Failed,
    );
}

/// What a restore brought, as the protocol says it.
fn restored_backup(restore: &BackupRestore) -> RestoredBackup {
    RestoredBackup {
        total: restore.total as u64,
        imported: restore.imported as u64,
        skipped: restore.skipped as u64,
        failed: restore.failed as u64,
    }
}

/// Why a restore restored nothing, or stopped, as the protocol says it.
fn restore_error(error: RestoreError) -> BackendError {
    match error {
        RestoreError::NoBackup => BackendError::bad_request("the homeserver has no key backup"),
        RestoreError::NoKey => BackendError::bad_request(
            "this device holds no key for the key backup; verify it with your recovery key first",
        ),
        RestoreError::WrongKey => BackendError::bad_request(
            "the key this device holds does not open the current key backup",
        ),
        RestoreError::Untrusted => {
            BackendError::bad_request("the current key backup is not trusted")
        }
        RestoreError::Changed => BackendError::bad_request(
            "the key backup changed while it was being restored; try again",
        ),
        RestoreError::Malformed(error) => {
            BackendError::internal(format!("fetching keys from the backup: {error}"))
        }
        RestoreError::Sdk(error) => {
            let mut error = error.into_backend_error();
            error.message = format!("fetching keys from the backup: {}", error.message);
            error
        }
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
