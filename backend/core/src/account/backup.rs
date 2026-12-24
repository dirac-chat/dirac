//! The account's backup of room keys on the homeserver: what this device
//! does with it, fetching every key it holds, deleting it, and giving
//! recovery a new key.

use dirac_protocol::{
    BackendError, ErrorCode,
    crypto::{
        BackupDeletion, BackupDeletionPlan, BackupInfo, BackupToDelete, EnableRecoveryParams,
        KeyBackup, KeyBackupState, KeyChangeParams, PartialBackupRestore, RecoverParams,
        RecoveryKey, RestoreProgress, RestoredBackup, WaitingKeys,
    },
};
use std::{
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use eyeball::SharedObservable;
use futures_util::{FutureExt, Stream, StreamExt, future, stream::select_all};
use matrix_sdk::{
    encryption::{
        VerificationState,
        backups::{
            BackupDeletion as SdkDeletion, BackupRestore, BackupState, BackupToDelete as SdkBackup,
            Backups, CurrentBackup, RestoreError, RestorePolicy, UploadState,
            futures::SteadyStateError,
        },
        recovery::RecoveryState,
    },
    event_handler::RawEvent,
    ruma::{
        api::{
            client::backup::{delete_backup_version, get_backup_info, get_latest_backup_info},
            error::ErrorKind,
        },
        events::{AnyGlobalAccountDataEvent, GlobalAccountDataEventType},
        time::Instant,
    },
    sleep::sleep,
    timeout::timeout,
};

/// The custom value of the state store that holds the version of the backup
/// Set Up Message Backup made and has not saved the key of to recovery yet.
const BACKUP_SETUP: &[u8] = b"dirac.backup_setup";

/// The custom value of the state store that holds the version of the key
/// backup whose every key this device has fetched, by itself or when asked.
const BACKUP_RESTORED: &[u8] = b"dirac.backup_restored";

/// How long the automatic restore waits before it tries again after a
/// failure, at first and at most; the wait doubles with each failure. A sync
/// that runs again (the network is back, the app is in front) ends a wait
/// longer than `RESTORE_RETRY_RUNNING`.
const RESTORE_RETRY_FIRST: Duration = Duration::from_secs(5);
const RESTORE_RETRY_MOST: Duration = Duration::from_secs(10 * 60);
const RESTORE_RETRY_RUNNING: Duration = Duration::from_secs(30);

/// How many restores in a row may end because the backup changed under them
/// or its answer was cut short before that is told as a failure: the restore
/// starts over by itself, and the next one is as good as ever.
const CUT_SHORT_UNTOLD: u32 = 2;

/// How long the upload of room keys to the backup waits before it is tried
/// again after a failure, one wait after the other; the last one repeats.
const UPLOAD_RETRY_WAITS: [Duration; 6] = [
    Duration::from_secs(5),
    Duration::from_secs(15),
    Duration::from_secs(30),
    Duration::from_secs(60),
    Duration::from_secs(120),
    Duration::from_secs(5 * 60),
];

/// How long counting the room keys an upload left may take.
const COUNT_LIMIT: Duration = Duration::from_secs(5);
/// How long a user about to log out waits for the last room keys to reach the
/// backup.
#[cfg(not(test))]
const BACK_UP_LIMIT: Duration = Duration::from_secs(10);
#[cfg(test)]
const BACK_UP_LIMIT: Duration = Duration::from_secs(1);

use super::{
    Active,
    crypto::{BACKUP_DISABLED, BackupMark, KEY_BACKUP, key_change_error, recovery_error},
    key_wakes::KeyWake,
};
use crate::{
    conn::Emitter,
    error::{Context, IntoBackendError, Result},
    util::{BoxStream, boxed},
};

/// Whether `error` is the homeserver's or the network's rather than the
/// keys': no answer, a token being renewed, too many requests, a server or a
/// gateway failing.
pub(super) fn not_the_keys(error: &BackendError) -> bool {
    error.code == ErrorCode::Network
        || error.matrix.as_ref().is_some_and(|matrix| {
            matrix.status == 401 || matrix.status == 429 || matrix.status >= 500
        })
}

/// Whether the homeserver or the network failed a request, rather than
/// refused it: no answer, a token being renewed, too many requests, a server
/// or a gateway failing. An answer that could not be read is none of these:
/// asked again, it is likely the same, and it is told.
fn homeserver_failed(error: &matrix_sdk::HttpError) -> bool {
    use matrix_sdk::HttpError;
    if let Some(answer) = error.as_client_api_error() {
        return matches!(answer.status_code.as_u16(), 401 | 429 | 500..);
    }
    match error {
        HttpError::Api(_) | HttpError::IntoHttp(_) => false,
        HttpError::Cached(error) => homeserver_failed(error),
        _ => true,
    }
}

/// What is told of an answer about the key backup that could not be read.
const UNREADABLE_ANSWER: &str = "The homeserver's answer about the key backup could not be read";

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

/// Follows the upload of room keys to the backup for as long as the account
/// is active. A failed upload is told once, followed at once by an idle
/// state, and nothing tries it again until the next room key arrives: so a
/// failure is recorded here, for every view opened afterwards, and the upload
/// is tried again after a growing wait (`UPLOAD_RETRY_WAITS`) until one goes
/// through or the backup is no longer in use. An upload that starts or goes
/// through meanwhile, for a new room key, ends the failure as well.
pub(super) async fn upload_watch_task(active: Arc<Active>) {
    let backups = active.client.encryption().backups();
    let failed = &active.restoring.upload_failed;
    let mut uploads = std::pin::pin!(
        backups
            .wait_for_steady_state()
            .subscribe_to_progress()
            .inspect(|state| {
                if let Ok(state) = state {
                    active.restoring.uploading(state);
                }
            })
    );
    loop {
        match uploads.next().await {
            None => return,
            Some(Ok(UploadState::Error)) => {}
            Some(Ok(UploadState::Uploading(_) | UploadState::Done)) => {
                failed.set_if_not_eq(false);
                continue;
            }
            Some(_) => continue,
        }
        failed.set_if_not_eq(true);
        let mut waits = UPLOAD_RETRY_WAITS.iter().chain(std::iter::repeat(
            UPLOAD_RETRY_WAITS.last().expect("there are waits"),
        ));
        loop {
            let wait = *waits.next().expect("the waits repeat");
            // An upload for a new room key may go through meanwhile.
            let through = async {
                while let Some(state) = uploads.next().await {
                    if matches!(state, Ok(UploadState::Done)) {
                        return true;
                    }
                }
                false
            };
            tokio::select! {
                through = through => {
                    if !through {
                        return;
                    }
                    break;
                }
                () = sleep(wait) => {}
            }
            if !backups.are_enabled().await {
                break;
            }
            tracing::info!("uploading the room keys to the backup again");
            match backups.wait_for_steady_state().await {
                Ok(()) => break,
                Err(error) => tracing::warn!(%error, "the room keys could not be backed up again"),
            }
        }
        failed.set_if_not_eq(false);
    }
}

/// Uploads every room key this device has to the backup in use. Whether all
/// are in.
async fn upload_keys(backups: &Backups) -> bool {
    let mut states = std::pin::pin!(backups.state_stream());
    loop {
        match backups.wait_for_steady_state().await {
            // A backup deleted here meanwhile takes no more keys.
            Ok(()) => return backups.are_enabled().await,
            Err(SteadyStateError::Lagged) => {}
            // About to be in use, as right after a start.
            Err(SteadyStateError::BackupDisabled)
                if matches!(
                    backups.state(),
                    BackupState::Creating | BackupState::Enabling | BackupState::Resuming
                ) =>
            {
                if states.next().await.is_none() {
                    return false;
                }
            }
            Err(error) => {
                tracing::warn!(%error, "not every room key could be backed up");
                return false;
            }
        }
    }
}

/// The one restore of the key backup that runs at a time, and the outcome of
/// each, which a request that came while it ran takes as its own.
pub struct Restoring {
    lock: tokio::sync::Mutex<()>,
    done: tokio::sync::watch::Sender<Option<Result<RestoredBackup>>>,
    status: SharedObservable<RestoreStatus>,
    recovery_error: SharedObservable<Option<RecoveryErrorNotice>>,
    availability: SharedObservable<BackupAvailability>,
    availability_changed: Arc<tokio::sync::Notify>,
    /// The last look at the homeserver's current backup and when it was asked
    /// for, see `Active::backup_as_of`.
    looked: tokio::sync::Mutex<Option<(Instant, LookedBackup)>>,
    /// Whether the last upload of room keys to the backup failed, see
    /// `upload_watch_task`.
    upload_failed: SharedObservable<bool>,
    /// The room keys not in the backup yet, as far as was found, see
    /// `KeyBackup::waiting`.
    waiting: SharedObservable<u64>,
    /// How often an upload found every room key in the backup.
    all_backed_up: AtomicU64,
    /// Whether a key backup was restored to its end in this sign-in, see
    /// `KeyBackup::restored`. Never goes back: what the automatic restore
    /// does afterwards (a new backup, a look that fails) is not shown.
    complete: SharedObservable<bool>,
    /// Whether the automatic restore looked at the backup in use and has
    /// nothing to do with it: restored, or not one it may restore. Until
    /// then the first restore is shown as under way, also between two tries.
    nothing_due: SharedObservable<bool>,
    /// How many restores in a row were cut short, see `CUT_SHORT_UNTOLD`.
    cut_short: std::sync::atomic::AtomicU32,
    /// See `KeyBackup::recovering`.
    recovering: SharedObservable<bool>,
}

/// While it is held, a Recovery Key is opening recovery.
pub(super) struct Recovering<'a>(&'a SharedObservable<bool>);

impl Drop for Recovering<'_> {
    fn drop(&mut self) {
        self.0.set_if_not_eq(false);
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct RecoveryErrorNotice {
    backup: SdkBackup,
    message: String,
    recovery_was_complete: bool,
}

/// The homeserver's current backup, or why it could not be read.
type LookedBackup = std::result::Result<Option<CurrentBackup>, String>;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
enum BackupAvailability {
    #[default]
    Unknown,
    Absent,
    Present(SdkBackup),
}

impl BackupAvailability {
    fn of(backup: &LookedBackup) -> Self {
        match backup {
            Ok(Some(backup)) => Self::Present(SdkBackup {
                version: backup.version.clone(),
                public_key: backup.public_key.clone(),
            }),
            Ok(None) => Self::Absent,
            Err(_) => Self::Unknown,
        }
    }

    fn available(&self) -> Option<bool> {
        match self {
            Self::Unknown => None,
            Self::Absent => Some(false),
            Self::Present(_) => Some(true),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
enum RestoreStatus {
    #[default]
    Idle,
    Loading(RestoreProgress),
    Partial(PartialBackupRestore),
    /// With why, in Dirac's words; none when the homeserver or the network
    /// failed it, whose own words are no reason to tell about the keys.
    Failed(Option<String>),
}

impl Default for Restoring {
    fn default() -> Self {
        Self {
            lock: Default::default(),
            done: tokio::sync::watch::channel(None).0,
            status: SharedObservable::new(RestoreStatus::Idle),
            recovery_error: SharedObservable::new(None),
            availability: SharedObservable::new(BackupAvailability::Unknown),
            availability_changed: Default::default(),
            looked: Default::default(),
            upload_failed: SharedObservable::new(false),
            waiting: SharedObservable::new(0),
            all_backed_up: Default::default(),
            complete: SharedObservable::new(false),
            nothing_due: SharedObservable::new(false),
            cut_short: Default::default(),
            recovering: SharedObservable::new(false),
        }
    }
}

impl Restoring {
    /// What the upload task says of the room keys that wait.
    fn uploading(&self, state: &UploadState) {
        match state {
            UploadState::Uploading(counts) => {
                self.waiting
                    .set_if_not_eq(counts.total.saturating_sub(counts.backed_up) as u64);
            }
            UploadState::Done => {
                self.all_backed_up.fetch_add(1, Ordering::SeqCst);
                self.waiting.set_if_not_eq(0);
            }
            // Keys that failed to go up still wait.
            UploadState::Error | UploadState::Idle => {}
        }
    }

    pub(super) fn recovering(&self) -> Recovering<'_> {
        self.recovering.set_if_not_eq(true);
        Recovering(&self.recovering)
    }

    /// The restore as the stream shows it: the one running, if it is shown,
    /// or, until a first one came to its end, the one that is due, so that
    /// nothing between two tries looks like the end.
    fn shown(&self, state: BackupState) -> Option<RestoreProgress> {
        match self.status.get() {
            RestoreStatus::Loading(progress) => Some(progress),
            RestoreStatus::Idle
                if state == BackupState::Enabled
                    && !self.complete.get()
                    && !self.nothing_due.get() =>
            {
                Some(RestoreProgress::default())
            }
            _ => None,
        }
    }

    /// Takes in what a restore came to. One nobody `asked` for tells
    /// nothing once a restore came to its end before, and of what it meets
    /// before that only what asking again does not mend.
    fn conclude(
        &self,
        asked: bool,
        restore: &std::result::Result<BackupRestore, RestoreError>,
        recorded: &Result<()>,
    ) {
        use std::sync::atomic::Ordering;
        let status = restore_status(restore, recorded);
        let through = restore.is_ok() && recorded.is_ok();
        let cut_short = match restore {
            Err(
                RestoreError::Changed
                | RestoreError::Incomplete { .. }
                | RestoreError::Malformed(_),
            ) => self.cut_short.fetch_add(1, Ordering::SeqCst) < CUT_SHORT_UNTOLD,
            _ => {
                self.cut_short.store(0, Ordering::SeqCst);
                false
            }
        };
        let told_before = self.complete.get();
        if through {
            // First, so that no value shows the end as another start.
            self.complete.set_if_not_eq(true);
        }
        if asked {
            self.status.set(status);
        } else if told_before {
            self.settled();
        } else if through {
            self.status.set(status);
        } else {
            // A failure told stays until a restore comes through.
            let failed = matches!(self.status.get(), RestoreStatus::Failed(_));
            // Another backup than this device can use took its place: what is
            // missing then is the key, which the session's state tells.
            let not_ours = matches!(
                restore,
                Err(RestoreError::NoBackup
                    | RestoreError::NoKey
                    | RestoreError::WrongKey
                    | RestoreError::Untrusted)
            );
            match status {
                RestoreStatus::Failed(_) if !cut_short && !not_ours => {
                    self.status.set(status);
                }
                _ if failed => {}
                _ => {
                    self.status.set(RestoreStatus::Idle);
                }
            }
        }
    }

    pub(super) fn clear_recovery_error(&self) {
        self.recovery_error.set_if_not_eq(None);
    }

    fn update_backup_availability(&self, availability: BackupAvailability) {
        // A failed read cannot establish that the last known backup is gone.
        if availability != BackupAvailability::Unknown {
            self.clear_stale_error(&availability);
            self.availability.set_if_not_eq(availability);
        }
    }

    fn clear_stale_error(&self, availability: &BackupAvailability) {
        self.recovery_error.update_if(|error| {
            let stale = error.as_ref().is_some_and(|error| match availability {
                BackupAvailability::Unknown => false,
                BackupAvailability::Absent => true,
                BackupAvailability::Present(backup) => backup != &error.backup,
            });
            if stale {
                *error = None;
            }
            stale
        });
    }

    fn failed(&self, message: String) {
        self.status
            .set_if_not_eq(RestoreStatus::Failed(Some(message)));
    }

    /// Whose turn a restore asked for is: the outcome of one that ran while
    /// it waited, or its own turn, once no restore holds the lock. A lock
    /// held without a restore running (the automatic restore looking at what
    /// was restored, and finding nothing to do) gives its turn when it lets
    /// go, without an outcome.
    async fn take_turn(&self) -> Turn<'_> {
        let mut done = self.done.subscribe();
        done.mark_unchanged();
        if let Ok(lock) = self.lock.try_lock() {
            return Turn::Run(lock);
        }
        let outcome = |done: &tokio::sync::watch::Receiver<Option<Result<RestoredBackup>>>| {
            Turn::Outcome(done.borrow().clone().unwrap_or_else(|| {
                Err(BackendError::internal(
                    "the restore under way ended without an outcome",
                ))
            }))
        };
        tokio::select! {
            changed = done.changed() => match changed {
                Ok(()) => outcome(&done),
                Err(_) => Turn::Outcome(Err(BackendError::internal("the restore under way was dropped"))),
            },
            lock = self.lock.lock() => {
                // A restore that ended just as the lock came free is taken.
                if done.has_changed().unwrap_or(false) {
                    outcome(&done)
                } else {
                    Turn::Run(lock)
                }
            }
        }
    }

    /// The version restored is the homeserver's current one, every key of
    /// it fetched: a failure shown from before is no longer so.
    fn settled(&self) {
        self.status.update_if(|status| match status {
            RestoreStatus::Failed(_) => {
                *status = RestoreStatus::Idle;
                true
            }
            _ => false,
        });
    }
}

/// What a restore asked for gets: the outcome of the one that ran meanwhile,
/// or the turn to run.
enum Turn<'a> {
    Outcome(Result<RestoredBackup>),
    Run(tokio::sync::MutexGuard<'a, ()>),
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
pub(super) enum AutoRestore {
    /// Nothing to restore now.
    Idle,
    /// A restore ran: the backup is looked at again at once.
    Again,
    /// The backup could not be read or restored: tried again later.
    Failed,
}

/// When the values of `states` change. The SDK tells its states again after
/// every look at them, changed or not.
fn changes_of<T: PartialEq>(states: impl Stream<Item = T>) -> impl Stream<Item = ()> {
    let mut last = None;
    states.filter_map(move |state| {
        let changed = last.as_ref() != Some(&state);
        last = Some(state);
        future::ready(changed.then_some(()))
    })
}

/// Restores each version of the key backup once, in the background, as soon
/// as this device can use it: its key is known and opens the homeserver's
/// current backup, which is trusted. Keys missing after that are fetched one
/// by one, when a message cannot be read. A restore cut short, by a failure
/// or the end of the app, is done again, the next time here.
pub(super) async fn auto_restore_task(active: Arc<Active>) {
    let started = Instant::now();
    let encryption = active.client.encryption();
    encryption.wait_for_e2ee_initialization_tasks().await;
    let states = boxed(encryption.backups().state_stream().map(|_| ()));
    let verification = boxed(encryption.verification_state());
    restore_on_changes(&active, started, states, verification).await;
}

/// The state of this device's verification, and the identity it is verified
/// under. A reset of the identity leaves this device as verified as before:
/// the backup is then looked at for the new one.
async fn verified_as(
    client: &matrix_sdk::Client,
    state: VerificationState,
) -> (VerificationState, Option<String>) {
    let identity = super::carry::verified_under_of(client).await;
    (state, identity.ok().flatten())
}

/// Looks at the key backup now, and again at each change of its state
/// (`states`) and of what this device is verified under (read anew at each
/// of `verification`).
async fn restore_on_changes(
    active: &Active,
    started: Instant,
    mut states: BoxStream<()>,
    mut verification: BoxStream<VerificationState>,
) {
    let mut started = Some(started);
    let client = &active.client;
    // Both begin with what is so now, which the first look sees.
    states.next().await;
    let Some(state) = verification.next().await else {
        return;
    };
    let verified = SharedObservable::new(verified_as(client, state).await);
    let mut changes = select_all([states, boxed(verified.subscribe().map(|_| ()))]);
    // Beside the looks, never inside the stream they wait on: a read of the
    // crypto store that is started and then not polled while a look goes on
    // keeps its connection to the store. Android has one to read with, and
    // the look, and every read after it, would wait for it for good.
    let following = async {
        while let Some(state) = verification.next().await {
            verified.set_if_not_eq(verified_as(client, state).await);
        }
        future::pending::<()>().await
    };
    let looking = async {
        let mut running = active.front_sync();
        let mut retry = RESTORE_RETRY_FIRST;
        active.load_restored().await;
        loop {
            let since = started.take().unwrap_or_else(|| {
                // What changed before the look, the look sees.
                while let Some(Some(())) = changes.next().now_or_never() {}
                Instant::now()
            });
            let wait = match Box::pin(active.restore_new_backup(since)).await {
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
                    Some(wait) => {
                        sleep(wait.min(RESTORE_RETRY_RUNNING)).await;
                        let runs = async {
                            while let Some(runs) = running.changed().await {
                                if runs {
                                    return;
                                }
                            }
                            future::pending::<()>().await
                        };
                        tokio::select! {
                            () = sleep(wait.saturating_sub(RESTORE_RETRY_RUNNING)) => {}
                            () = runs => {}
                        }
                    }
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
    };
    tokio::select! {
        () = following => {}
        () = looking => {}
    }
}

/// How soon the homeserver is asked again at first while the backup is
/// awaited, see `backup_status_task`.
#[cfg(not(test))]
const POLL_FIRST: Duration = Duration::from_secs(30);
#[cfg(test)]
const POLL_FIRST: Duration = Duration::from_secs(1);
/// A look at the security settings this soon after the homeserver was asked
/// is answered by it: the app subscribes as its page loads, right after the
/// start asked.
const LOOK_ANSWERED: Duration = Duration::from_secs(5);

/// Follow the backup version even when no Devices view is open. A version
/// check can wait for HTTP without holding up local changes in trust or recovery.
pub(super) async fn backup_status_task(active: Arc<Active>) {
    let started = Instant::now();
    let encryption = active.client.encryption();
    let backups = encryption.backups();
    let recovery = encryption.recovery();
    let restoring = &active.restoring;
    let availability_changed = &restoring.availability_changed;
    let wakes = active.key_wakes().await;
    // While it waits for the backup to turn up, or a notice to go, the
    // homeserver is asked again after `POLL_FIRST`, then less and less
    // often while its answer stays the same, and at once on whatever may
    // change it (`Active::key_wakes`).
    let versions = futures_util::stream::unfold(
        (
            None::<BackupAvailability>,
            POLL_FIRST,
            Instant::now(),
            backups.state_stream(),
            boxed(changes_of(recovery.state_stream())),
            restoring.recovery_error.subscribe(),
            wakes.stream,
        ),
        |(last, mut wait, asked, mut states, mut recovery_states, mut errors, mut wakes)| {
            let active = &active;
            let encryption = &encryption;
            let backups = &backups;
            let recovery = &recovery;
            async move {
                // The first question may be the restore's, asked since the
                // start, unless something changed after it.
                let mut since = started;
                if last.is_some() {
                    let poll = restoring.recovery_error.get().is_some()
                        || (backups.state() != BackupState::Enabled
                            && recovery.state() == RecoveryState::Incomplete);
                    let mut woken = false;
                    let mut next = poll.then(|| Instant::now() + wait);
                    let polled = loop {
                        tokio::select! {
                            _ = states.next() => break false,
                            _ = recovery_states.next() => break false,
                            _ = errors.next() => break false,
                            () = availability_changed.notified() => break false,
                            () = super::key_wakes::until(next) => break !woken,
                            Some(wake) = wakes.next() => {
                                let answered = wake == KeyWake::Looked
                                    && !poll
                                    && asked.elapsed() < LOOK_ANSWERED;
                                if !answered {
                                    woken = true;
                                    next = super::key_wakes::brought_forward(next, asked + POLL_FIRST);
                                }
                            }
                        }
                    };
                    if !polled {
                        wait = POLL_FIRST;
                    }
                } else {
                    // The state of the backup and of recovery is worked out
                    // at a start: asked before that, the homeserver would be
                    // asked again for the changes.
                    let mut set_up =
                        std::pin::pin!(encryption.wait_for_e2ee_initialization_tasks());
                    loop {
                        tokio::select! {
                            biased;
                            Some(wake) = wakes.next() => {
                                if wake == KeyWake::Changed {
                                    since = Instant::now();
                                }
                            }
                            () = &mut set_up => break,
                        }
                    }
                }
                // The answer covers what changed before it is asked for.
                while let Some(Some(_)) = states.next().now_or_never() {}
                while let Some(Some(_)) = recovery_states.next().now_or_never() {}
                while let Some(Some(_)) = errors.next().now_or_never() {}
                while let Some(Some(wake)) = wakes.next().now_or_never() {
                    if wake == KeyWake::Changed {
                        since = Instant::now();
                    }
                }
                if last.is_some() {
                    since = Instant::now();
                }
                let (asked, backup) = active.backup_as_of(since).await;
                let available = BackupAvailability::of(&backup);
                let same = last.as_ref() == Some(&available);
                if last.is_some() {
                    wait = super::key_wakes::next_wait(wait, POLL_FIRST, same);
                }
                let state = (
                    Some(available),
                    wait,
                    asked,
                    states,
                    recovery_states,
                    errors,
                    wakes,
                );
                Some(((), state))
            }
        },
    );
    let mut versions = std::pin::pin!(versions);
    let (preference_changed, mut preference_changes) = tokio::sync::mpsc::channel::<()>(1);
    let notices = restoring.recovery_error.clone();
    let handle =
        active
            .client
            .add_event_handler(move |_: AnyGlobalAccountDataEvent, raw: RawEvent| {
                if let Ok(event) = serde_json::from_str::<serde_json::Value>(raw.get()) {
                    let event_type = event["type"].as_str();
                    if event_type == Some(KEY_BACKUP) && event["content"]["enabled"] == false {
                        notices.set_if_not_eq(None);
                    }
                    if matches!(event_type, Some(KEY_BACKUP | BACKUP_DISABLED)) {
                        let _ = preference_changed.try_send(());
                    }
                }
                async {}
            });
    let _guard = active.client.event_handler_drop_guard(handle);
    let mut trust = active.device_trust_changes().await;
    let mut recovery_states = std::pin::pin!(recovery.state_stream());
    let mut errors = restoring.recovery_error.subscribe();
    // The checks go on beside what follows from them: one that is not polled
    // meanwhile would keep the connection to the crypto store it reads over
    // from the reads below (`restore_on_changes`).
    let checked = tokio::sync::Notify::new();
    let checking = async {
        while let Some(()) = versions.next().await {
            checked.notify_one();
        }
    };
    let telling = async {
        loop {
            tokio::select! {
                () = checked.notified() => {}
                Some(_) = trust.next() => {},
                Some(_) = recovery_states.next() => {},
                Some(()) = preference_changes.recv() => {},
                Some(_) = errors.next() => {},
            }
            if let Some(error) = restoring.recovery_error.get() {
                let complete = recovery.state() == RecoveryState::Enabled;
                let clear = (complete && !error.recovery_was_complete)
                    || active.own_device_verified().await == Some(false)
                    || active.stored_backup_turned_off().await;
                restoring.recovery_error.update_if(|current| {
                    if current.as_ref() != Some(&error) {
                        return false;
                    }
                    if clear {
                        *current = None;
                        return true;
                    }
                    if error.recovery_was_complete && !complete {
                        *current = Some(RecoveryErrorNotice {
                            recovery_was_complete: false,
                            ..error
                        });
                        return true;
                    }
                    false
                });
            }
        }
    };
    tokio::select! {
        () = checking => {}
        () = telling => {}
    }
}

impl Active {
    pub(super) async fn key_backup_stream(&self, emitter: &Emitter) -> Result<()> {
        self.looked_at_keys();
        let backups = self.client.encryption().backups();
        let mut changes = select_all([
            boxed(self.restoring.waiting.subscribe().map(|_| ())),
            boxed(self.restoring.availability.subscribe().map(|_| ())),
            boxed(self.restoring.recovery_error.subscribe().map(|_| ())),
            boxed(backups.state_stream().map(|_| ())),
            boxed(self.restoring.status.subscribe().map(|_| ())),
            boxed(
                select_all([
                    self.restoring.upload_failed.subscribe(),
                    self.restoring.complete.subscribe(),
                    self.restoring.nothing_due.subscribe(),
                    self.restoring.recovering.subscribe(),
                ])
                .map(|_| ()),
            ),
        ]);
        // Known before anything is shown: a start of the app never shows a
        // device that has its keys as one that is fetching them.
        self.load_restored().await;
        let mut last = None;
        loop {
            let restore = self.restoring.status.get();
            let availability = self.restoring.availability.get();
            let recovery_error = self.restoring.recovery_error.get().and_then(|error| {
                matches!(&availability, BackupAvailability::Present(backup) if backup == &error.backup)
                    .then_some(error.message)
            });
            let value = KeyBackup {
                state: backup_state(backups.state()),
                waiting: self.restoring.waiting.get(),
                upload_failed: self.restoring.upload_failed.get(),
                restore: self.restoring.shown(backups.state()),
                restored: self.restoring.complete.get(),
                recovering: self.restoring.recovering.get(),
                restore_failed: matches!(&restore, RestoreStatus::Failed(_)),
                restore_error: match &restore {
                    RestoreStatus::Failed(message) => message.clone(),
                    _ => None,
                },
                restore_partial: match restore {
                    RestoreStatus::Partial(partial) => Some(partial),
                    _ => None,
                },
                backup_available: availability.available(),
                recovery_error,
            };
            if last.as_ref() != Some(&value) {
                emitter.snap(&value);
                last = Some(value);
            }
            if changes.next().await.is_none() {
                return Ok(());
            }
        }
    }

    /// Uploads the room keys that are not in the backup yet and waits for it,
    /// `BACK_UP_LIMIT` at most. A key made here, for the first message in a
    /// room say, otherwise goes up only with a later sync.
    pub(super) async fn back_up_keys(&self) -> Result<WaitingKeys> {
        let backups = self.client.encryption().backups();
        if let Ok(true) = timeout(upload_keys(&backups), BACK_UP_LIMIT).await {
            self.restoring.waiting.set_if_not_eq(0);
            return Ok(WaitingKeys { waiting: 0 });
        }
        let before = self.restoring.all_backed_up.load(Ordering::SeqCst);
        let mut waiting = timeout(self.count_waiting_keys(), COUNT_LIMIT)
            .await
            .map_err(|_| BackendError::internal("counting the message keys took too long"))??;
        // Without a backup in use, none is on its way there.
        if backups.are_enabled().await {
            self.restoring.waiting.set_if_not_eq(waiting);
        }
        // The upload came to its end while they were counted.
        if self.restoring.all_backed_up.load(Ordering::SeqCst) != before {
            self.restoring.waiting.set_if_not_eq(0);
            waiting = 0;
        }
        Ok(WaitingKeys { waiting })
    }

    /// How many room keys the crypto store holds that are not in the backup.
    /// The SDK gives no such count: its export passes every key through the
    /// choice of what to export, and nothing is exported. It reads the whole
    /// store, so only what an upload left is counted this way.
    async fn count_waiting_keys(&self) -> Result<u64> {
        let mut waiting = 0;
        let mut read = false;
        let export = self
            .client
            .encryption()
            .export_room_keys_to_string_with(
                |_, _| {
                    read = true;
                    future::ready(Err("only counted".to_owned()))
                },
                |key| {
                    waiting += u64::from(!key.backed_up());
                    false
                },
            )
            .await;
        match export {
            Err(error) if !read => Err(error).context("counting the message keys"),
            _ => Ok(waiting),
        }
    }

    pub(super) async fn recovery_backup(&self) -> Option<SdkBackup> {
        let backups = self.client.encryption().backups();
        if let Ok(backup) = backups.deletion_plan().await {
            self.restoring.update_backup_availability(match backup {
                Some(backup) => BackupAvailability::Present(backup),
                None => BackupAvailability::Absent,
            });
        }
        match self.restoring.availability.get() {
            BackupAvailability::Present(backup) => Some(backup),
            BackupAvailability::Unknown | BackupAvailability::Absent => None,
        }
    }

    pub(super) async fn report_recovery_error(&self, backup: SdkBackup, message: String) {
        // Publishing the failure must not require another homeserver answer.
        // The backup observer checks the scope when a version becomes known.
        if !self.stored_backup_turned_off().await
            && self.own_device_verified().await == Some(true)
            && matches!(self.restoring.availability.get(), BackupAvailability::Present(current) if current == backup)
        {
            self.restoring
                .recovery_error
                .set_if_not_eq(Some(RecoveryErrorNotice {
                    backup,
                    message,
                    // An error in the rest of the command can come after the SDK
                    // finished importing recovery. The next completion clears it.
                    recovery_was_complete: self.client.encryption().recovery().state()
                        == RecoveryState::Enabled,
                }));
        }
    }

    async fn stored_backup_turned_off(&self) -> bool {
        let account = self.client.account();
        let read = |event_type: &'static str| {
            let account = account.clone();
            async move {
                account
                    .account_data_raw(GlobalAccountDataEventType::from(event_type))
                    .await
                    .ok()
                    .flatten()
                    .and_then(|raw| raw.deserialize_as::<serde_json::Value>().ok())
            }
        };
        if let Some(enabled) = read(KEY_BACKUP)
            .await
            .and_then(|content| content["enabled"].as_bool())
        {
            return !enabled;
        }
        read(BACKUP_DISABLED)
            .await
            .is_some_and(|content| content["disabled"] == true)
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
        self.looked_at_keys();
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
        let _restoring = match self.restoring.take_turn().await {
            Turn::Outcome(outcome) => return outcome,
            Turn::Run(lock) => lock,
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

    /// Takes from the store whether a backup was restored in this sign-in,
    /// see `Restoring::complete`.
    async fn load_restored(&self) {
        if self.restoring.complete.get() {
            return;
        }
        match self.restored_backup().await {
            Ok(Some(_)) => {
                self.restoring.complete.set_if_not_eq(true);
            }
            Ok(None) => {}
            Err(error) => {
                tracing::warn!(error = %error.message, "could not read which key backup was restored");
            }
        }
    }

    /// The homeserver's current backup, as an answer asked for after `since`
    /// tells it, and when it was asked for: one answer serves both the
    /// automatic restore and what is shown of the backup at a start, which it
    /// is taken into here.
    async fn backup_as_of(&self, since: Instant) -> (Instant, LookedBackup) {
        let mut looked = self.restoring.looked.lock().await;
        if let Some((asked, backup)) = looked.as_ref().filter(|(asked, _)| *asked > since) {
            return (*asked, backup.clone());
        }
        let asked = Instant::now();
        let backup = self.client.encryption().backups().current_backup().await;
        let backup = backup.map_err(|error| error.to_string());
        self.restoring
            .update_backup_availability(BackupAvailability::of(&backup));
        *looked = Some((asked, backup.clone()));
        (asked, backup)
    }

    /// Restores the homeserver's current key backup in the background,
    /// unless this device restored that version before: only one this
    /// device can use, whose key it holds and whose signature it trusts.
    /// The SDK checks the version it restores again, as it downloads it.
    /// An answer of the homeserver asked for after `since` will do.
    pub(super) async fn restore_new_backup(&self, since: Instant) -> AutoRestore {
        let nothing_due = &self.restoring.nothing_due;
        if self.client.encryption().backups().state() != BackupState::Enabled {
            nothing_due.set_if_not_eq(false);
            return AutoRestore::Idle;
        }
        let outcome = self.look_at_backup(since).await;
        if outcome == AutoRestore::Idle {
            nothing_due.set_if_not_eq(true);
        }
        outcome
    }

    async fn look_at_backup(&self, since: Instant) -> AutoRestore {
        let backups = self.client.encryption().backups();
        let mut current = match self.backup_as_of(since).await.1 {
            Ok(Some(current)) => current,
            Ok(None) => return AutoRestore::Idle,
            // Not a failed restore: nothing was restored or lost, and the
            // homeserver is asked again after a wait.
            Err(error) => {
                tracing::warn!(%error, "could not read the key backup to restore it");
                return AutoRestore::Failed;
            }
        };
        // A backup made before the identity, or kept across its reset, is
        // signed only by the device that made it, which no other device
        // trusts once it is gone: the identity signs it as soon as a device
        // holding both can. The backup is read once more here, never in a
        // loop: a homeserver whose reads disagree on the new signature gets
        // the look again later, after the wait of a failed restore.
        if current.key_matches == Some(true) && !current.signed_by_identity {
            match backups.sign_current_with_identity().await {
                Ok(true) => match backups.current_backup().await {
                    Ok(Some(signed)) if signed.trusted => current = signed,
                    Ok(Some(_)) => {
                        tracing::warn!(
                            "the key backup is not trusted yet, though the identity signed it"
                        );
                        return AutoRestore::Failed;
                    }
                    Ok(None) => return AutoRestore::Idle,
                    Err(error) => {
                        tracing::warn!(%error, "could not read the key backup to restore it");
                        return AutoRestore::Failed;
                    }
                },
                Ok(false) => {}
                Err(error) if !current.trusted => {
                    tracing::warn!(%error, "could not sign the key backup with the account's identity");
                    return AutoRestore::Failed;
                }
                Err(error) => {
                    tracing::warn!(%error, "could not sign the key backup with the account's identity");
                }
            }
        }
        if current.key_matches != Some(true) || !current.trusted {
            return AutoRestore::Idle;
        }
        let _restoring = self.restoring.lock.lock().await;
        // A restore that was asked for may have taken it meanwhile.
        match self.restored_backup().await {
            Ok(restored) if restored.as_deref() == Some(current.version.as_str()) => {
                self.restoring.settled();
                return AutoRestore::Idle;
            }
            Ok(_) => {}
            Err(error) => {
                tracing::warn!(error = %error.message, "could not read which key backup was restored");
                if !self.restoring.complete.get() {
                    self.restoring.failed(error.message);
                }
                return AutoRestore::Failed;
            }
        }
        self.restoring.nothing_due.set_if_not_eq(false);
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
            // Nothing this device may restore by itself now: no backup, or
            // none it can open or trusts any longer.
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
        // What nobody asked for shows its way only until a first restore came
        // to its end, and never in place of a failure that is told.
        let asked = policy == RestorePolicy::MatchingKey;
        let shown = asked
            || (!self.restoring.complete.get()
                && !matches!(status.get(), RestoreStatus::Failed(_)));
        if shown {
            status.set(RestoreStatus::Loading(RestoreProgress::default()));
        }
        if let Err(error) = backups.follow_server().await {
            tracing::warn!(%error, "could not compare the backup with the server's");
        }
        // The stream is told about every hundredth of the keys, not each one.
        let last = std::sync::atomic::AtomicUsize::new(0);
        let progress = |done: usize, total: usize| {
            if !shown {
                return;
            }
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
        self.restoring.conclude(asked, &restore, &recorded);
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
        #[cfg(feature = "test-hooks")]
        if let Some(user_id) = self.client.user_id() {
            crate::test_hooks::note_backup_restored(user_id.as_str(), &restore.version);
        }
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
                self.restoring
                    .update_backup_availability(BackupAvailability::Absent);
                self.restoring.availability_changed.notify_one();
                BackupDeletion::Deleted
            }
            SdkDeletion::Changed(now) => {
                self.restoring.availability_changed.notify_one();
                BackupDeletion::Changed {
                    now: deletion_plan(now),
                }
            }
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
        // The entire response was processed. Fetching it again cannot repair
        // entries whose data could not be decrypted or imported.
        (Ok(restore), Ok(())) => RestoreStatus::Partial(PartialBackupRestore {
            total: restore.total as u64,
            failed: restore.failed as u64,
        }),
        // The homeserver did not answer, was renewing the session, was busy
        // or failing: nothing wrong with the keys, and the automatic restore
        // tries again later. Until a first restore came to its end, the
        // stream goes on showing it as under way (`Restoring::shown()`).
        (Err(RestoreError::Sdk(matrix_sdk::Error::Http(error))), _) if homeserver_failed(error) => {
            RestoreStatus::Idle
        }
        // Answered with what is no answer of the request: said, and the
        // automatic restore still tries again later.
        (Err(RestoreError::Sdk(matrix_sdk::Error::Http(error))), _)
            if error.as_client_api_error().is_none() =>
        {
            RestoreStatus::Failed(Some(UNREADABLE_ANSWER.to_owned()))
        }
        // Refused: the homeserver's words are no reason to tell.
        (Err(RestoreError::Sdk(matrix_sdk::Error::Http(_))), _) => RestoreStatus::Failed(None),
        (Err(error), _) => RestoreStatus::Failed(Some(error.to_string())),
        (_, Err(error)) => RestoreStatus::Failed(Some(error.message.clone())),
    }
}

#[cfg(test)]
#[test]
fn a_state_told_again_is_no_change() {
    let told = futures_util::stream::iter([1, 1, 2, 2, 1]);
    let changes = changes_of(told).collect::<Vec<_>>().now_or_never();
    assert_eq!(changes.map(|changes| changes.len()), Some(3));
}

#[cfg(test)]
#[test]
fn a_failure_shown_ends_once_the_current_version_is_restored() {
    let restoring = Restoring::default();
    restoring.failed("recording the restored key backup: full".into());
    restoring.settled();
    assert_eq!(restoring.status.get(), RestoreStatus::Idle);
    // Keys of the version that could not be read stay told.
    let partial = RestoreStatus::Partial(PartialBackupRestore {
        total: 3,
        failed: 1,
    });
    restoring.status.set(partial.clone());
    restoring.settled();
    assert_eq!(restoring.status.get(), partial);
}

#[cfg(test)]
#[test]
fn a_recovery_error_is_cleared_when_its_backup_is_gone_or_replaced() {
    let restoring = Restoring::default();
    let backup = SdkBackup {
        version: "1".into(),
        public_key: Some("original".into()),
    };
    let error = RecoveryErrorNotice {
        backup: backup.clone(),
        message: "Could not read the backup secret".into(),
        recovery_was_complete: false,
    };
    restoring.recovery_error.set(Some(error.clone()));
    restoring.clear_stale_error(&BackupAvailability::Present(backup.clone()));
    assert_eq!(restoring.recovery_error.get(), Some(error.clone()));
    restoring.clear_stale_error(&BackupAvailability::Absent);
    assert_eq!(restoring.recovery_error.get(), None);
    restoring.recovery_error.set(Some(error));
    restoring.clear_stale_error(&BackupAvailability::Present(SdkBackup {
        public_key: Some("replacement".into()),
        ..backup
    }));
    assert_eq!(restoring.recovery_error.get(), None);
}

#[cfg(test)]
#[test]
fn a_failure_of_the_homeserver_or_the_network_is_not_the_keys() {
    use dirac_protocol::MatrixErrorInfo;
    let answered = |status: u16, errcode: &str| BackendError {
        code: ErrorCode::Matrix,
        message: "Token is not active".into(),
        matrix: Some(MatrixErrorInfo {
            errcode: errcode.into(),
            status,
            retry_after_ms: None,
        }),
    };
    assert!(not_the_keys(&answered(401, "M_UNKNOWN_TOKEN")));
    assert!(not_the_keys(&answered(429, "M_LIMIT_EXCEEDED")));
    assert!(not_the_keys(&answered(502, "M_UNKNOWN")));
    assert!(not_the_keys(&BackendError::new(ErrorCode::Network, "cut")));
    assert!(!not_the_keys(&answered(403, "M_FORBIDDEN")));
    assert!(!not_the_keys(&BackendError::bad_request(
        "wrong recovery key or passphrase"
    )));
}

#[cfg(test)]
#[test]
fn unreadable_entries_are_reported_without_failing_the_restore() {
    let restored = BackupRestore::default();
    assert_eq!(restore_status(&Ok(restored), &Ok(())), RestoreStatus::Idle);
    let partial = BackupRestore {
        failed: 1,
        ..BackupRestore::default()
    };
    assert!(matches!(
        restore_status(&Ok(partial), &Ok(())),
        RestoreStatus::Partial(details) if details.failed == 1
    ));
    assert!(matches!(
        restore_status(&Err(RestoreError::NoKey), &Ok(())),
        RestoreStatus::Failed(Some(_))
    ));
    // A homeserver or a network that failed is no failed restore.
    let cut = matrix_sdk::HttpError::Transport("Token is not active".to_owned());
    assert_eq!(
        restore_status(
            &Err(RestoreError::Sdk(matrix_sdk::Error::Http(Box::new(cut)))),
            &Ok(())
        ),
        RestoreStatus::Idle
    );
    assert!(matches!(
        restore_status(
            &Ok(BackupRestore::default()),
            &Err(BackendError::internal("store failed"))
        ),
        RestoreStatus::Failed(_)
    ));
}

#[cfg(test)]
#[test]
fn an_answer_that_cannot_be_read_is_told() {
    use matrix_sdk::ruma::api::error::{DeserializationError, FromHttpResponseError};
    let unreadable = serde_json::from_str::<serde_json::Value>("<html>").unwrap_err();
    let unreadable = matrix_sdk::HttpError::Api(Box::new(FromHttpResponseError::Deserialization(
        DeserializationError::from(unreadable),
    )));
    assert!(!homeserver_failed(&unreadable));
    assert_eq!(
        restore_status(
            &Err(RestoreError::Sdk(matrix_sdk::Error::Http(Box::new(
                unreadable
            )))),
            &Ok(())
        ),
        RestoreStatus::Failed(Some(UNREADABLE_ANSWER.to_owned()))
    );
}

#[cfg(test)]
fn restored(failed: usize) -> std::result::Result<BackupRestore, RestoreError> {
    Ok(BackupRestore {
        version: "1".to_owned(),
        total: 3,
        failed,
        ..Default::default()
    })
}

#[cfg(test)]
#[test]
fn the_first_restore_shows_as_under_way_until_it_came_to_its_end() {
    let restoring = Restoring::default();
    let unanswered = || {
        Err(RestoreError::Sdk(
            matrix_sdk::HttpError::Transport("cut".to_owned()).into(),
        ))
    };
    // Due, though nothing runs yet, and only once the backup can be used.
    assert!(restoring.shown(BackupState::Enabled).is_some());
    assert!(restoring.shown(BackupState::Unknown).is_none());
    // A download that failed, or was cut short a few times, is not the end.
    for attempt in [
        unanswered(),
        Err(RestoreError::Changed),
        Err(RestoreError::Incomplete { read: 1, listed: 3 }),
    ] {
        restoring
            .status
            .set(RestoreStatus::Loading(RestoreProgress {
                done: 1,
                total: 3,
            }));
        restoring.conclude(false, &attempt, &Ok(()));
        assert_eq!(restoring.status.get(), RestoreStatus::Idle);
        assert!(restoring.shown(BackupState::Enabled).is_some());
        assert!(!restoring.complete.get());
    }
    restoring.conclude(false, &restored(0), &Ok(()));
    assert!(restoring.complete.get());
    assert!(restoring.shown(BackupState::Enabled).is_none());
}

#[cfg(test)]
#[test]
fn after_the_first_restore_nothing_done_by_itself_shows() {
    let restoring = Restoring::default();
    restoring.conclude(false, &restored(0), &Ok(()));
    restoring.nothing_due.set(false);
    for attempt in [
        Err(RestoreError::Changed),
        Err(RestoreError::Changed),
        Err(RestoreError::Changed),
        Err(RestoreError::Untrusted),
        restored(1),
        restored(0),
    ] {
        restoring.conclude(false, &attempt, &Ok(()));
        assert_eq!(restoring.status.get(), RestoreStatus::Idle);
        assert!(restoring.shown(BackupState::Enabled).is_none());
        assert!(restoring.complete.get());
    }
}

#[cfg(test)]
#[test]
fn a_backup_cut_short_again_and_again_is_told() {
    let restoring = Restoring::default();
    let cut = || Err(RestoreError::Incomplete { read: 1, listed: 3 });
    for _ in 0..CUT_SHORT_UNTOLD {
        restoring.conclude(false, &cut(), &Ok(()));
        assert_eq!(restoring.status.get(), RestoreStatus::Idle);
    }
    restoring.conclude(false, &cut(), &Ok(()));
    assert!(matches!(restoring.status.get(), RestoreStatus::Failed(_)));
    // Told until a restore comes through, not only until the next try.
    restoring.conclude(
        false,
        &Err(RestoreError::Sdk(
            matrix_sdk::HttpError::Transport("cut".to_owned()).into(),
        )),
        &Ok(()),
    );
    assert!(matches!(restoring.status.get(), RestoreStatus::Failed(_)));
    restoring.conclude(false, &restored(0), &Ok(()));
    assert_eq!(restoring.status.get(), RestoreStatus::Idle);
}

#[cfg(test)]
#[tokio::test]
async fn a_restore_asked_for_runs_when_the_lock_is_let_go_without_an_outcome() {
    use std::time::Duration;
    let restoring = Restoring::default();

    // The automatic restore holds the lock, finds nothing to do and lets go.
    let held = restoring.lock.lock().await;
    let turn = restoring.take_turn();
    tokio::pin!(turn);
    assert!(
        tokio::time::timeout(Duration::from_millis(50), &mut turn)
            .await
            .is_err()
    );
    drop(held);
    let turn = tokio::time::timeout(Duration::from_secs(1), turn)
        .await
        .expect("the request takes its turn");
    assert!(matches!(turn, Turn::Run(_)));
}

#[cfg(test)]
#[tokio::test]
async fn a_restore_asked_for_takes_the_outcome_of_the_one_running() {
    use std::time::Duration;
    let restoring = Restoring::default();
    let held = restoring.lock.lock().await;
    let turn = restoring.take_turn();
    tokio::pin!(turn);
    assert!(
        tokio::time::timeout(Duration::from_millis(50), &mut turn)
            .await
            .is_err()
    );
    let restored = RestoredBackup {
        total: 3,
        imported: 2,
        skipped: 1,
        failed: 0,
    };
    restoring.done.send_replace(Some(Ok(restored)));
    drop(held);
    let turn = tokio::time::timeout(Duration::from_secs(1), turn)
        .await
        .expect("the request takes the outcome");
    assert!(
        matches!(turn, Turn::Outcome(Ok(outcome)) if outcome.total == 3 && outcome.imported == 2)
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
        RestoreError::Incomplete { read, listed } => BackendError::internal(format!(
            "the homeserver sent {read} of the {listed} keys of the backup; try again"
        )),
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

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;
    use crate::account::{AccountBackend, auth, fake};

    const VERSION: &str = "/_matrix/client/v3/room_keys/version";
    const ME: &str = "@me:example.org";
    const WAIT: Duration = Duration::from_secs(30);

    /// What the homeserver holds.
    #[derive(Default)]
    struct Holds {
        backup: Option<Value>,
        identity: Option<Value>,
        device: Value,
        /// The account data every sync serves.
        told: Value,
        /// Whether the encryption setup of a start waits for its answer.
        set_up_held: bool,
        /// Whether room keys for the backup are refused, or not answered.
        keys_refused: bool,
        keys_held: bool,
    }

    type Held = Arc<std::sync::Mutex<Holds>>;

    fn answer(held: &Held, received: &fake::Received) -> Option<(u16, Value)> {
        let missing = || (404, json!({ "errcode": "M_NOT_FOUND", "error": "none" }));
        let method = received.method.as_str();
        let path = received.path.trim_start_matches("/_matrix/client/");
        if path.ends_with("/org.matrix.simplified_msc3575/sync") {
            std::thread::sleep(Duration::from_millis(100));
            return Some((
                200,
                json!({
                    "pos": "1", "lists": {}, "rooms": {},
                    "extensions": { "account_data": { "global": [held.lock().unwrap().told] } },
                }),
            ));
        }
        if path.ends_with("/account_data/m.secret_storage.default_key") {
            while held.lock().unwrap().set_up_held {
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        if path == "v3/room_keys/keys" && method == "PUT" {
            while held.lock().unwrap().keys_held {
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        let mut held = held.lock().unwrap();
        Some(match (method, path) {
            ("PUT", "v3/room_keys/keys") if held.keys_refused => {
                (403, json!({ "errcode": "M_FORBIDDEN", "error": "not now" }))
            }
            ("PUT", "v3/room_keys/keys") => (200, json!({ "count": 1, "etag": "1" })),
            ("DELETE", "v3/room_keys/version/1") => {
                held.backup = None;
                (200, json!({}))
            }
            // Made, or signed by the identity.
            ("POST", "v3/room_keys/version") | ("PUT", "v3/room_keys/version/1") => {
                let mut backup = received.body.clone();
                backup["version"] = json!("1");
                backup["count"] = json!(0);
                backup["etag"] = json!("0");
                held.backup = Some(backup);
                (200, json!({ "version": "1" }))
            }
            ("GET", "v3/room_keys/version" | "v3/room_keys/version/1") => held
                .backup
                .clone()
                .map_or_else(missing, |backup| (200, backup)),
            ("GET", "v3/room_keys/keys") => (200, json!({ "rooms": {} })),
            ("POST", "v3/keys/upload") => {
                if let Some(device) = received.body.get("device_keys") {
                    held.device = device.clone();
                }
                (200, json!({ "one_time_key_counts": {} }))
            }
            ("POST", "v3/keys/device_signing/upload") => {
                held.identity = Some(received.body.clone());
                (200, json!({}))
            }
            ("POST", "v3/keys/signatures/upload") => {
                let signed = &received.body[ME]["DEVICE"]["signatures"][ME];
                for (key, signature) in signed.as_object().into_iter().flatten() {
                    held.device["signatures"][ME][key] = signature.clone();
                }
                (200, json!({ "failures": {} }))
            }
            ("POST", "v3/keys/query") => {
                let mut answer = json!({ "device_keys": { ME: { "DEVICE": held.device } } });
                if let Some(identity) = &held.identity {
                    for usage in ["master", "self_signing", "user_signing"] {
                        answer[format!("{usage}_keys")] =
                            json!({ ME: identity[format!("{usage}_key")] });
                    }
                }
                (200, answer)
            }
            ("PUT", path) if path.contains("/account_data/") => (200, json!({})),
            ("GET", path) if path.contains("/account_data/") => missing(),
            _ => return None,
        })
    }

    fn received<T: Send + 'static>(
        receiver: tokio::sync::mpsc::UnboundedReceiver<T>,
    ) -> BoxStream<T> {
        boxed(futures_util::stream::unfold(
            receiver,
            async |mut receiver| {
                let item = receiver.recv().await?;
                Some((item, receiver))
            },
        ))
    }

    fn requests(log: &fake::Log, line: &str) -> usize {
        let log = log.lock().unwrap();
        log.iter()
            .filter(|request| request.starts_with(line))
            .count()
    }

    fn asked(log: &fake::Log) -> usize {
        requests(log, &format!("GET {VERSION}"))
    }

    async fn until(log: &fake::Log, what: &str, met: impl Fn() -> bool) {
        tokio::time::timeout(WAIT, async {
            while !met() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{what}: {:#?}", log.lock().unwrap()));
    }

    async fn known(active: &Active, log: &fake::Log) {
        until(log, "the backup is known", || {
            active.restoring.availability.get().available() == Some(true)
                && active.restoring.nothing_due.get()
                && requests(log, &format!("PUT {VERSION}")) > 0
        })
        .await;
    }

    /// An account whose backup is made, signed and restored, with `told` as
    /// its account data, for a start to follow.
    async fn backed_up(told: Value) -> (AccountBackend, std::path::PathBuf, fake::Log, Held) {
        let held = Held::default();
        held.lock().unwrap().told = told;
        let (account, active, dir, log) = auth::tests::signed_in({
            let held = held.clone();
            move |received| answer(&held, received)
        })
        .await;
        known(&active, &log).await;
        // The account data is stored, and nothing is asked again any more.
        tokio::time::sleep(POLL_FIRST * 2).await;
        (account, dir, log, held)
    }

    /// A start asks for the backup once, for the automatic restore and what
    /// is shown of it, and the account data the homeserver serves again has
    /// it not asked again; changed account data does.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_start_asks_for_the_backup_once() {
        let default_key = |key: &str| {
            json!({
                "type": "m.secret_storage.default_key",
                "content": { "key": key },
            })
        };
        let (account, dir, log, held) = backed_up(default_key("a")).await;

        let before = asked(&log);
        let (account, active) = auth::tests::restarted(account, &dir).await;
        known(&active, &log).await;
        tokio::time::sleep(POLL_FIRST * 3).await;
        assert_eq!(asked(&log) - before, 1, "a start asks once");

        held.lock().unwrap().told = default_key("b");
        until(&log, "asked again once something changed", || {
            asked(&log) - before > 1
        })
        .await;
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A look at the backup that begins while this device's verification is
    /// read again comes to its end, and the crypto store goes on answering,
    /// over the single connection for reads a phone has: right after a first
    /// login both come together, and nothing about encryption was answered
    /// again until the app was closed.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_look_while_the_verification_is_read_leaves_the_store_answering() {
        let told = json!({
            "type": "m.secret_storage.default_key",
            "content": { "key": "a" },
        });
        let (account, dir, log, _held) = backed_up(told).await;
        let (account, active) = auth::tests::restarted(account, &dir).await;
        known(&active, &log).await;

        let (state, states) = tokio::sync::mpsc::unbounded_channel();
        let (verified, verification) = tokio::sync::mpsc::unbounded_channel();
        let _ = (state.send(()), verified.send(VerificationState::Verified));
        let task = tokio::spawn({
            let active = active.clone();
            let (states, verification) = (received(states), received(verification));
            async move { restore_on_changes(&active, Instant::now(), states, verification).await }
        });
        let encryption = active.client.encryption();
        for turn in 0..20 {
            let _ = (verified.send(VerificationState::Verified), state.send(()));
            tokio::time::sleep(Duration::from_millis(20)).await;
            let device = tokio::time::timeout(Duration::from_secs(10), encryption.get_own_device())
                .await
                .unwrap_or_else(|_| panic!("turn {turn}: the crypto store does not answer"));
            assert!(device.unwrap().is_some());
        }
        task.abort();
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Has the crypto store take in a new room key, as one made for a first
    /// message is: nothing uploads it at once.
    async fn new_room_key(active: &Active) {
        use matrix_sdk::ruma::{device_id, room_id, user_id};
        use matrix_sdk_base::crypto::{
            olm::{InboundGroupSession, SenderData},
            types::EventEncryptionAlgorithm,
            vodozemac::{
                Curve25519PublicKey, Curve25519SecretKey, Ed25519SecretKey,
                megolm::{GroupSession, SessionConfig},
            },
        };

        let signing_key = Ed25519SecretKey::new().public_key();
        let key = InboundGroupSession::new(
            Curve25519PublicKey::from(&Curve25519SecretKey::new()),
            signing_key,
            room_id!("!vault:example.org"),
            &GroupSession::new(SessionConfig::version_1()).session_key(),
            SenderData::sender_verified(
                user_id!("@me:example.org"),
                device_id!("DEVICE"),
                signing_key,
            ),
            None,
            EventEncryptionAlgorithm::MegolmV1AesSha2,
            None,
            false,
        )
        .unwrap();
        let machine = active.client.olm_machine_for_testing().await;
        machine
            .as_ref()
            .unwrap()
            .store()
            .import_exported_room_keys(vec![key.export().await], |_, _| {})
            .await
            .unwrap();
    }

    /// A user about to log out hears how many room keys are not in the
    /// backup, whether the homeserver refuses them or does not answer, and
    /// the stream says the same until they are in.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_room_keys_an_upload_leaves_are_counted() {
        let (account, dir, log, held) = backed_up(json!({})).await;
        let (account, active) = auth::tests::restarted(account, &dir).await;
        known(&active, &log).await;
        let waiting = || active.restoring.waiting.get();
        let back_up = async || {
            tokio::time::timeout(WAIT, active.back_up_keys())
                .await
                .expect("an answer whatever the homeserver does")
                .unwrap()
                .waiting
        };

        held.lock().unwrap().keys_refused = true;
        new_room_key(&active).await;
        assert_eq!(back_up().await, 1, "refused");
        assert_eq!(waiting(), 1);
        held.lock().unwrap().keys_refused = false;
        assert_eq!(back_up().await, 0, "taken");
        assert_eq!(waiting(), 0);

        held.lock().unwrap().keys_held = true;
        new_room_key(&active).await;
        assert_eq!(back_up().await, 1, "not answered");
        assert_eq!(waiting(), 1);
        held.lock().unwrap().keys_held = false;
        until(&log, "the key goes up by itself", || waiting() == 0).await;
        assert_eq!(back_up().await, 0);

        // Without a backup, the keys are left, and not shown as on their way.
        active
            .client
            .encryption()
            .backups()
            .disable()
            .await
            .unwrap();
        assert_eq!(back_up().await, 2, "no backup in use");
        assert_eq!(waiting(), 0);

        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// What changes after the restore asked for the backup, and before the
    /// first question for what is shown of it, has it asked for again: the
    /// older answer does not tell of the change.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_change_after_the_first_question_of_a_start_is_asked_about() {
        let key_backup =
            |of: u32| json!({ "type": KEY_BACKUP, "content": { "enabled": true, "of": of } });
        let (account, dir, log, held) = backed_up(key_backup(1)).await;

        held.lock().unwrap().set_up_held = true;
        let before = asked(&log);
        let (account, active) = auth::tests::restarted(account, &dir).await;
        // Nothing else listens before the setup is over.
        until(&log, "the check listens", || {
            active.key_looks.subscriber_count() == 1
        })
        .await;
        // The restore's question.
        let (_, backup) = active.backup_as_of(Instant::now()).await;
        assert!(matches!(backup, Ok(Some(_))), "{backup:?}");
        // Heard here after the check, which listened first.
        let mut wakes = active.key_wakes().await;
        held.lock().unwrap().told = key_backup(2);
        let heard = async { while wakes.stream.next().await != Some(KeyWake::Changed) {} };
        tokio::time::timeout(WAIT, heard)
            .await
            .expect("the change is heard");
        assert_eq!(asked(&log) - before, 1, "the setup is not over");

        held.lock().unwrap().set_up_held = false;
        until(&log, "asked again after the change", || {
            asked(&log) - before > 1
        })
        .await;
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
