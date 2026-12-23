//! End-to-end encryption: recovery of the account's secrets, resetting the
//! account's identity, and exporting and importing room keys.

use std::sync::{Arc, atomic::Ordering};

use std::time::Duration;

use dirac_protocol::{
    BackendError, ErrorCode,
    crypto::{
        CancelResetParams, EnableRecoveryParams, ExportKeysParams, ExportedKeys, ImportKeysParams,
        ImportedKeys, RecoverParams, RecoveryKey, ResetIdentityParams, StagedRecoveryKey,
    },
    session::ResetProgress,
};
use futures_util::{StreamExt, future, stream};
use matrix_sdk::{
    BoxFuture,
    encryption::{
        CrossSigningResetAuthType, CrossSigningResetHandle, KeyExportError, RoomKeyImportError,
        backups::BackupState,
        identity_archive::{ArchiveState, AttemptState, Ended},
        recovery::RecoveryError,
        secret_storage::{ImportError, SecretStorageError},
    },
    ruma::{events::GlobalAccountDataEventType, serde::Raw},
    sleep::sleep,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{Active, uia::Refusal};
use crate::{
    conn::Asker,
    error::{Context, IntoBackendError, Result},
    host::Host,
    util::{BoxStream, boxed},
};

/// Whether a reset command failed in a way that put nothing on the
/// homeserver: the user gave up on its questions, it cannot be done here, or
/// the homeserver refused the request. A failure without the homeserver's
/// answer is not one.
fn refused(error: &BackendError) -> bool {
    matches!(error.code, ErrorCode::Unsupported | ErrorCode::Cancelled)
        || error
            .matrix
            .as_ref()
            .is_some_and(|matrix| (400..500).contains(&matrix.status))
}

/// Recovery asked for on a device that is not verified now.
fn unverified_recovery() -> BackendError {
    BackendError::new(
        ErrorCode::BadRequest,
        "This device is not verified, so it cannot set up recovery. Verify this device first.",
    )
}

pub(super) fn recovery_error(error: RecoveryError) -> BackendError {
    match error {
        RecoveryError::Sdk(error) => error.into_backend_error(),
        // What the user typed does not open the storage. Everything else in
        // this family is a server or account state the user cannot fix by
        // typing again.
        RecoveryError::SecretStorage(SecretStorageError::SecretStorageKey(_)) => {
            BackendError::new(ErrorCode::BadRequest, "wrong recovery key or passphrase")
        }
        // This device knew an older backup: acting on it would undo what
        // another device did.
        RecoveryError::BackupChangedElsewhere => BackendError::new(
            ErrorCode::BadRequest,
            "the key backup changed on another device; verify this device again \
             with your recovery key first",
        ),
        // Another device made a backup since the user was shown there was
        // none: that one stays.
        RecoveryError::BackupExistsOnServer => BackendError::new(
            ErrorCode::BadRequest,
            "your account has a message backup already",
        ),
        // Another device kept a new recovery key while this one changed it:
        // that device's key stays.
        RecoveryError::KeyChangeSuperseded => BackendError::new(
            ErrorCode::BadRequest,
            "the recovery key was changed on another device meanwhile, and that key stays",
        ),
        other => BackendError::internal(other.to_string()),
    }
}

/// A failure to keep or drop a change of recovery key. `not_found` means the
/// key the user was shown opens nothing, and never will; the message says
/// why, in a sentence for the user.
pub(super) fn key_change_error(error: RecoveryError) -> BackendError {
    let gone = |message: &str| BackendError::new(ErrorCode::NotFound, message);
    match error {
        // Another change of key, in another window, or a restart, settled
        // this one first.
        RecoveryError::NoKeyChange => gone(
            "A change of key made in another window replaced it. Discard any copy you saved, \
             and finish that change or change the key again.",
        ),
        // Both drop the change before they are returned.
        RecoveryError::StagedKeyIncomplete => gone(
            "It could not read everything your old Recovery Key does, so the old key stays in \
             use. Discard any copy you saved, and change the key again.",
        ),
        RecoveryError::BackupChangedElsewhere => gone(
            "Your key backup changed on another device meanwhile, so the old Recovery Key stays \
             in use. Discard any copy you saved, and verify this device again before you change \
             the key.",
        ),
        RecoveryError::KeyChangeSuperseded => gone(
            "Your Recovery Key was changed on another device meanwhile, and the key set there \
             stays in use. Discard any copy you saved of this one.",
        ),
        other => recovery_error(other),
    }
}

fn import_error(error: RoomKeyImportError) -> BackendError {
    match error {
        // A file decrypts with its passphrase or not at all: a wrong
        // passphrase and a damaged file look the same.
        RoomKeyImportError::Export(KeyExportError::InvalidMac) => {
            BackendError::bad_request("wrong passphrase, or a damaged file")
        }
        RoomKeyImportError::Export(KeyExportError::KeyDerivation(error)) => {
            BackendError::internal(format!("deriving the file's key: {error}"))
        }
        RoomKeyImportError::Export(_) => BackendError::bad_request("not a key export file"),
        RoomKeyImportError::Io(error) => {
            BackendError::bad_request(format!("could not read the file: {error}"))
        }
        other => BackendError::internal(other.to_string()),
    }
}

/// The key derivation of a room key export, done by the host.
fn derivation(
    host: &Arc<dyn Host>,
    passphrase: String,
) -> impl FnOnce(Vec<u8>, u32) -> BoxFuture<'static, std::result::Result<Vec<u8>, String>> {
    let host = host.clone();
    move |salt, rounds| {
        Box::pin(async move { host.pbkdf2_sha512(&passphrase, &salt, rounds).await })
    }
}

/// The user's choice about the key backup, in any client: `m.key_backup`
/// (Matrix 1.19), or the unstable event before it, which the SDK reads.
pub(super) const KEY_BACKUP: &str = "m.key_backup";
pub(super) const BACKUP_DISABLED: &str = "m.org.matrix.custom.backup_disabled";

/// The state store's custom value that records an identity reset, from
/// before its new identity goes to the homeserver until the user kept the
/// recovery key of the new identity, so that a reset the backend stopped in
/// the middle of is finished after a restart.
const IDENTITY_RESET: &[u8] = b"dirac.identity_reset";

/// An identity reset, as `IDENTITY_RESET` records it.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(super) struct IdentityReset {
    /// The master key of the identity the reset replaces, as this device
    /// knew it, if the account had one.
    replaced: Option<String>,
    /// The master key of the new identity, once the homeserver took it.
    new: Option<String>,
    /// The key backup the account had, which stays until the new identity's
    /// backup is in use.
    old_backup: Option<String>,
    /// The new recovery key the user was shown, which waits beside the old
    /// one until the user kept it, see `Active::acknowledge_reset`.
    #[serde(default)]
    staged: Option<String>,
    /// Whether this device holds every room key of the old backup, which
    /// the new backup then holds too, so that the old one can go.
    #[serde(default)]
    carried: bool,
    /// What the homeserver said of the old backup before its keys were
    /// carried: if it says something else later, keys reached it since,
    /// which the new backup may not hold, and it stays.
    #[serde(default)]
    carried_mark: Option<BackupMark>,
    /// Names this reset for `crypto.cancelReset`: the time it was recorded,
    /// in milliseconds since the Unix epoch. Zero for one recorded before
    /// resets had one.
    #[serde(default)]
    id: u64,
    /// Whether the SDK's archive names this reset's upload attempt by `id`
    /// (`ArchiveState::attempt_tag`): what ties the reset to its own
    /// identity. A record from before has nothing that does, and owns no
    /// identity.
    #[serde(default)]
    tagged: bool,
    /// How many upload attempts the SDK's archive had counted when the reset
    /// was recorded: the reset's own attempt comes after these, whatever its
    /// tag, as a second check beside it.
    #[serde(default)]
    attempts_before: Option<u64>,
}

/// What the homeserver says of a version of the key backup, which changes
/// with every key that reaches it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct BackupMark {
    pub(super) etag: String,
    pub(super) count: u64,
}

impl IdentityReset {
    /// Whether the user kept the reset's new recovery key: it is the
    /// account's default key, `default_key`. Only forgetting the reset is
    /// left then.
    fn key_kept(&self, default_key: Option<&str>) -> bool {
        self.staged.is_some() && self.staged.as_deref() == default_key
    }

    /// Whether the archive's latest attempt is this reset's own: the SDK
    /// recorded it with this reset's ID, before its keys went out
    /// (`reset_cross_signing_tagged`). Nothing else can carry that ID, also
    /// not an attempt made after a crash.
    fn attempt_is_ours(&self, archive: &ArchiveState) -> bool {
        self.tagged
            && archive.attempt_tag == Some(self.id)
            && self
                .attempts_before
                .is_none_or(|before| archive.generation > before)
    }

    /// Whether `master` is the master key of this reset's own identity: the
    /// one its attempt carried, as the archive tells it. Never for a record
    /// that is not tied to its attempt: that one is shown as unconfirmed,
    /// see `read_reset_progress`.
    fn owns(&self, archive: &ArchiveState, master: &str) -> bool {
        self.attempt_is_ours(archive) && archive.attempt_master.as_deref() == Some(master)
    }

    /// Whether no attempt to upload this reset's keys was recorded: the
    /// archive's latest attempt is not this reset's, and the reset never
    /// learned its identity. Only for a record tied to its attempt.
    fn nothing_went_out(&self, archive: &ArchiveState) -> bool {
        self.tagged && self.new.is_none() && !self.attempt_is_ours(archive)
    }

    /// The old key backup to delete, given the backup now in use, `latest`,
    /// and what the homeserver says of the old one now, `now`: only one whose
    /// every key was carried, which no key reached since, and which is not
    /// in use.
    fn old_backup_to_delete(&self, latest: Option<&str>, now: Option<&BackupMark>) -> Option<&str> {
        let old_backup = self.old_backup.as_deref()?;
        let carried = self.carried && self.carried_mark.is_some();
        (carried && latest != Some(old_backup) && now == self.carried_mark.as_ref())
            .then_some(old_backup)
    }
}

/// Keeps `resetProgress` and `identityReplaced` of the `session` stream
/// current: read again when an answer serves the account's identity, when
/// this device's verification changes, and when a command asks. While a reset
/// is `checking`, the homeserver is asked for the account's identity every
/// half minute: its answer is what settles the reset.
/// A new reset's ID, which no earlier reset had and no later one will: 53
/// random bits, whatever the clock says (a clock set back repeats times,
/// never these). Below 2^53, so the page reads it exactly; never zero, the
/// ID of records from before resets had one.
fn new_reset_id() -> u64 {
    loop {
        // A random transaction ID, folded into 64 bits (FNV-1a): the same
        // source of randomness on every target, the web included.
        let random = matrix_sdk::ruma::TransactionId::new();
        let folded = random
            .as_str()
            .bytes()
            .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
            });
        let id = folded & ((1 << 53) - 1);
        if id != 0 {
            return id;
        }
    }
}

pub(super) async fn reset_progress_task(active: Arc<Active>) {
    const CHECK_EVERY: Duration = Duration::from_secs(30);
    let encryption = active.client.encryption();
    encryption.wait_for_e2ee_initialization_tasks().await;
    let own = active.user_id.clone();
    let mut identities: BoxStream<()> = match encryption.user_identities_stream().await {
        Ok(updates) => boxed(
            updates
                .filter(move |update| {
                    future::ready(
                        update.new.contains_key(&own) || update.changed.contains_key(&own),
                    )
                })
                .map(|_| ()),
        ),
        Err(error) => {
            tracing::warn!(%error, "could not follow the account's identity");
            boxed(stream::pending())
        }
    };
    let mut verification: BoxStream<()> = boxed(encryption.verification_state().map(|_| ()));
    loop {
        active.refresh_reset_progress().await;
        let checking = active.reset_progress() == Some(ResetProgress::Checking);
        let tick = async {
            if checking {
                sleep(CHECK_EVERY).await;
            } else {
                future::pending::<()>().await;
            }
        };
        tokio::select! {
            update = identities.next() => {
                if update.is_none() {
                    identities = boxed(stream::pending());
                }
            }
            update = verification.next() => {
                if update.is_none() {
                    verification = boxed(stream::pending());
                }
            }
            () = active.reset_changed.notified() => {}
            () = tick => {
                if let Err(error) = encryption.request_user_identity(&active.user_id).await {
                    tracing::debug!(%error, "could not ask for the account's identity");
                }
            }
        }
    }
}

/// What an answer to a query of the account's own keys says of its
/// cross-signing identity.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Served {
    /// A complete identity whose two subkeys the master key signed.
    Valid,
    /// A complete identity that does not validate: a key that is not one,
    /// or a subkey the master key did not sign. Nothing a healthy account
    /// shows, even in the middle of a setup or a reset, which put all
    /// three keys in place in one upload.
    Invalid,
    /// Some of the three keys only: not evidence of anything (a client may
    /// upload them one at a time).
    Incomplete,
    /// No keys at all: an account that has not set cross-signing up yet.
    Nothing,
    /// The answer could not say: the account's homeserver is among its
    /// failures, whatever else it holds.
    Unknown,
}

/// The canonical JSON of a signed object, as its signatures cover it.
fn signed_json(object: &serde_json::Value) -> Option<String> {
    let mut object = object.as_object()?.clone();
    object.remove("signatures");
    object.remove("unsigned");
    matrix_sdk::ruma::CanonicalJsonValue::try_from(serde_json::Value::Object(object))
        .ok()
        .map(|canonical| canonical.to_string())
}

/// The one ed25519 key of a cross-signing key of `user_id` for `usage`, its
/// ID and the key; `None` when it is not such a key.
fn cross_signing_key(
    key: &serde_json::Value,
    user_id: &matrix_sdk::ruma::UserId,
    usage: &str,
) -> Option<(String, matrix_sdk_base::crypto::vodozemac::Ed25519PublicKey)> {
    use matrix_sdk_base::crypto::vodozemac::Ed25519PublicKey;
    if key.get("user_id")?.as_str()? != user_id.as_str() {
        return None;
    }
    if !key
        .get("usage")?
        .as_array()?
        .iter()
        .any(|u| u.as_str() == Some(usage))
    {
        return None;
    }
    let keys = key.get("keys")?.as_object()?;
    let [(id, public)] = keys.iter().collect::<Vec<_>>()[..] else {
        return None;
    };
    if !id.starts_with("ed25519:") {
        return None;
    }
    Some((
        id.clone(),
        Ed25519PublicKey::from_base64(public.as_str()?).ok()?,
    ))
}

/// Whether `subkey` is a cross-signing key of `user_id` for `usage` that
/// the master key (`master_id`, `master`) signed.
fn signed_by_master(
    subkey: &serde_json::Value,
    user_id: &matrix_sdk::ruma::UserId,
    usage: &str,
    master_id: &str,
    master: &matrix_sdk_base::crypto::vodozemac::Ed25519PublicKey,
) -> bool {
    use matrix_sdk_base::crypto::vodozemac::Ed25519Signature;
    if cross_signing_key(subkey, user_id, usage).is_none() {
        return false;
    }
    let Some(signature) = subkey
        .get("signatures")
        .and_then(|s| s.get(user_id.as_str()))
        .and_then(|s| s.get(master_id))
        .and_then(|s| s.as_str())
        .and_then(|s| Ed25519Signature::from_base64(s).ok())
    else {
        return false;
    };
    signed_json(subkey).is_some_and(|json| master.verify(json.as_bytes(), &signature).is_ok())
}

/// What `response`, an answer to a query of the keys of `user_id`, serves
/// of its identity, checked here as the SDK checks what it takes in.
fn served_identity(
    response: &matrix_sdk::ruma::api::client::keys::get_keys::v3::Response,
    user_id: &matrix_sdk::ruma::UserId,
) -> Served {
    if response
        .failures
        .contains_key(user_id.server_name().as_str())
    {
        return Served::Unknown;
    }
    let read = |raw: Option<&matrix_sdk::ruma::serde::Raw<_>>| {
        raw.map(|raw: &matrix_sdk::ruma::serde::Raw<_>| {
            serde_json::from_str::<serde_json::Value>(raw.json().get()).unwrap_or_default()
        })
    };
    let master = read(response.master_keys.get(user_id));
    let self_signing = read(response.self_signing_keys.get(user_id));
    let user_signing = read(response.user_signing_keys.get(user_id));
    let (master, self_signing, user_signing) = match (master, self_signing, user_signing) {
        (None, None, None) => return Served::Nothing,
        (Some(master), Some(self_signing), Some(user_signing)) => {
            (master, self_signing, user_signing)
        }
        _ => return Served::Incomplete,
    };
    let Some((master_id, master_key)) = cross_signing_key(&master, user_id, "master") else {
        return Served::Invalid;
    };
    let valid = signed_by_master(
        &self_signing,
        user_id,
        "self_signing",
        &master_id,
        &master_key,
    ) && signed_by_master(
        &user_signing,
        user_id,
        "user_signing",
        &master_id,
        &master_key,
    );
    if valid {
        Served::Valid
    } else {
        Served::Invalid
    }
}

/// What the homeserver serves of the account's identity now, asked only
/// while the SDK has taken none in (one it holds is in use, so nothing is
/// damaged for this device). `None` when the homeserver did not answer.
async fn served_now(active: &Active) -> Option<Served> {
    let encryption = active.client.encryption();
    let taken_in = || async {
        match encryption.get_user_identity(&active.user_id).await {
            Ok(identity) => Some(identity.is_some()),
            Err(error) => {
                tracing::warn!(%error, "could not read the account's identity");
                None
            }
        }
    };
    if taken_in().await? {
        return Some(Served::Valid);
    }
    let response = match active.client.send(active.own_keys_request()).await {
        Ok(response) => response,
        Err(error) => {
            tracing::debug!(%error, "could not ask for the account's own keys");
            return None;
        }
    };
    if taken_in().await? {
        return Some(Served::Valid);
    }
    Some(served_identity(&response, &active.user_id))
}

/// How long an identity that does not validate must keep being served,
/// on a second answer, before the user is told: one answer alone could
/// catch a homeserver halfway through storing a new identity.
#[cfg(not(test))]
const CONFIRM_AFTER: Duration = Duration::from_secs(30);
#[cfg(test)]
const CONFIRM_AFTER: Duration = Duration::from_millis(100);
/// How often the homeserver is asked again while the SDK holds no identity
/// of the account: whatever the last answer said, it can change.
#[cfg(not(test))]
const ASK_AGAIN: Duration = Duration::from_secs(60);
#[cfg(test)]
const ASK_AGAIN: Duration = Duration::from_millis(900);
/// How soon after an answer that could not say, or none.
#[cfg(not(test))]
const ASK_AGAIN_UNKNOWN: Duration = Duration::from_secs(60);
#[cfg(test)]
const ASK_AGAIN_UNKNOWN: Duration = Duration::from_millis(900);

/// Keeps `Active::identity_damaged` up to date, see
/// `Session::identity_damaged`: set only once two answers, at least
/// [`CONFIRM_AFTER`] apart, served a complete identity that does not
/// validate ([`Served::Invalid`]), and cleared by any answer that serves
/// something else or an identity the SDK took in. An answer that could not
/// say changes nothing. Asked at the start, whenever the account's identity
/// changes, and again and again while the SDK holds none.
pub(super) async fn identity_damage_task(active: Arc<Active>) {
    let encryption = active.client.encryption();
    encryption.wait_for_e2ee_initialization_tasks().await;
    let own = active.user_id.clone();
    let mut identities: BoxStream<()> = match encryption.user_identities_stream().await {
        Ok(updates) => boxed(
            updates
                .filter(move |update| {
                    future::ready(
                        update.new.contains_key(&own) || update.changed.contains_key(&own),
                    )
                })
                .map(|_| ()),
        ),
        Err(error) => {
            tracing::warn!(%error, "could not follow the account's identity");
            boxed(stream::pending())
        }
    };
    let mut invalid_since: Option<matrix_sdk::ruma::time::Instant> = None;
    // While the SDK holds no identity of the account, the homeserver is
    // asked again after `ASK_AGAIN`, then less and less often while its
    // answer stays the same, and at once on whatever may change it.
    let mut wakes = active.key_wakes().await;
    let mut last: Option<Option<Served>> = None;
    let mut slow = ASK_AGAIN;
    let mut asked: matrix_sdk::ruma::time::Instant;
    loop {
        // Not while the identity is set up after a login, or reset here.
        let served = {
            let _resetting = active.resetting.lock().await;
            asked = matrix_sdk::ruma::time::Instant::now();
            served_now(&active).await
        };
        active
            .identity_missing
            .set_if_not_eq(served == Some(Served::Nothing));
        let wait = match served {
            Some(Served::Invalid) => {
                let since = *invalid_since.get_or_insert_with(matrix_sdk::ruma::time::Instant::now);
                if since.elapsed() >= CONFIRM_AFTER {
                    active.identity_damaged.set_if_not_eq(true);
                    Some(ASK_AGAIN)
                } else {
                    Some(CONFIRM_AFTER.saturating_sub(since.elapsed()))
                }
            }
            Some(Served::Valid) => {
                invalid_since = None;
                active.identity_damaged.set_if_not_eq(false);
                // In use: asked again only when the identity changes.
                let taken_in = matches!(
                    encryption.get_user_identity(&active.user_id).await,
                    Ok(Some(_))
                );
                (!taken_in).then_some(ASK_AGAIN)
            }
            Some(Served::Incomplete | Served::Nothing) => {
                invalid_since = None;
                active.identity_damaged.set_if_not_eq(false);
                Some(ASK_AGAIN)
            }
            Some(Served::Unknown) | None => Some(ASK_AGAIN_UNKNOWN),
        };
        // Confirming a damaged identity keeps its own time.
        let confirming = matches!(served, Some(Served::Invalid)) && !active.identity_damaged.get();
        if last.is_some() {
            slow = super::key_wakes::next_wait(slow, ASK_AGAIN, last == Some(served));
        }
        last = Some(served);
        let wait = wait.map(|wait| if confirming { wait } else { wait.max(slow) });
        let mut next = wait.map(|wait| matrix_sdk::ruma::time::Instant::now() + wait);
        loop {
            tokio::select! {
                update = identities.next() => {
                    if update.is_none() {
                        identities = boxed(stream::pending());
                    }
                    break;
                }
                () = super::key_wakes::until(next) => break,
                Some(_) = wakes.stream.next() => {
                    slow = ASK_AGAIN;
                    next = super::key_wakes::brought_forward(next, asked + ASK_AGAIN);
                }
            }
        }
    }
}

/// Whether the identity the homeserver serves is still damaged, asked
/// again now: for a reset the damage notice offered, which goes ahead only
/// while it is (`ResetIdentityParams::only_if_damaged`).
pub(super) async fn still_damaged(active: &Active) -> bool {
    if !active.identity_damaged.get() {
        return false;
    }
    match served_now(active).await {
        Some(Served::Invalid) => true,
        // Nothing known now: not done, and the notice stays.
        Some(Served::Unknown) | None => false,
        // Repaired, replaced or gone: the notice goes too.
        Some(Served::Valid | Served::Incomplete | Served::Nothing) => {
            active.identity_damaged.set_if_not_eq(false);
            false
        }
    }
}

impl Active {
    pub(super) fn own_keys_request(
        &self,
    ) -> matrix_sdk::ruma::api::client::keys::get_keys::v3::Request {
        let mut request = matrix_sdk::ruma::api::client::keys::get_keys::v3::Request::new();
        request.device_keys.insert(self.user_id.clone(), Vec::new());
        request
    }

    /// The ID of the account's default recovery key, as the homeserver has
    /// it.
    pub(super) async fn default_recovery_key(&self) -> Result<Option<String>> {
        let raw = self
            .client
            .encryption()
            .secret_storage()
            .fetch_default_key_id()
            .await
            .context("reading the account's recovery key")?;
        Ok(raw
            .and_then(|raw| raw.deserialize().ok())
            .map(|content| content.key_id))
    }

    pub(super) async fn recover(&self, params: RecoverParams) -> Result<()> {
        self.looked_at_keys();
        // Under the lock a reset's commands hold, from the import on: a reset
        // is never finished for an identity this recovery puts in use.
        let _resetting = self.resetting.lock().await;
        let _recovering = self.restoring.recovering();
        self.restoring.clear_recovery_error();
        let backup = self.recovery_backup().await;
        let result = self.open_recovery(&params.key).await;
        // A homeserver or a network that failed the recovery says nothing
        // of the keys: the user, told in the dialog, tries again.
        if let (Err(error), Some(backup)) = (&result, backup)
            && !super::backup::not_the_keys(error)
        {
            self.report_recovery_error(backup, error.message.clone())
                .await;
        }
        result
    }

    async fn open_recovery(&self, key: &str) -> Result<()> {
        self.client
            .encryption()
            .recovery()
            // As typed: a passphrase is taken verbatim, and the SDK ignores
            // the spaces in a recovery key itself.
            .recover(key)
            .await
            .map_err(|error| match error {
                // The key opens recovery, whose identity keys a reset has
                // replaced since: it was not finished, or its new key was
                // not kept. The SDK fork still takes the backup key.
                RecoveryError::SecretStorage(SecretStorageError::ImportError {
                    error: ImportError::MismatchedPublicKeys,
                    ..
                }) => BackendError::new(
                    ErrorCode::NotFound,
                    "This Recovery Key is from before your identity was reset. It brings back \
                     messages from the key backup it holds, but cannot verify this device: use \
                     the new Recovery Key for that.",
                ),
                other => recovery_error(other),
            })?;
        // Read after the recovery, which takes the account's keys in anew:
        // whatever this device was verified by before may be gone. Success
        // means this device is verified now, its signature taken in, and
        // the homeserver's word on our keys, asked again, agrees.
        // This recovery's own answer, not an earlier one: without it the
        // proof is not known.
        let unchecked = || {
            BackendError::new(
                ErrorCode::NotFound,
                "This Recovery Key opened recovery, but this device's verification could not be checked. Try again.",
            )
        };
        if self.ask_own_keys().await.is_none() {
            return Err(unchecked());
        }
        let encryption = self.client.encryption();
        let signed = matches!(
            encryption.get_own_device().await,
            Ok(Some(device)) if device.is_cross_signed_by_owner()
        );
        match self.own_device_verified().await {
            Some(true) => {}
            // Signed, by an identity the recovery did not prove: it held
            // not all of its keys.
            Some(false) if signed => {
                return Err(BackendError::new(
                    ErrorCode::NotFound,
                    "This Recovery Key opened recovery, but it could not verify this device. Use another device to verify it.",
                ));
            }
            Some(false)
                if encryption
                    .cross_signing_status()
                    .await
                    .is_some_and(|status| status.has_self_signing) =>
            {
                return Err(BackendError::new(
                    ErrorCode::NotFound,
                    "This Recovery Key opened recovery, but this device could not be signed with it. Try again.",
                ));
            }
            Some(false) => {
                return Err(BackendError::new(
                    ErrorCode::NotFound,
                    "This Recovery Key opened recovery, but it could not verify this device. Use another device to verify it.",
                ));
            }
            None => return Err(unchecked()),
        }
        // Emoji usage v1.9.3 kept in secret storage, which the backup key
        // does not open.
        if self.emoji.wants_secret_storage() {
            match self
                .client
                .encryption()
                .secret_storage()
                .open_secret_store(key)
                .await
            {
                Ok(store) => self.emoji.secret_storage_opened(store),
                Err(error) => tracing::debug!(%error, "could not open older emoji usage"),
            }
        }
        // The user opened recovery as it is: a reset that may not have
        // reached the homeserver has nothing left to finish. Its attempt, if
        // still open, is superseded by the identity the user recovered: an
        // answer that serves its keys later does not put them in use over
        // it; only a verification does.
        if let Some(reset) = self.identity_reset().await?
            && reset.new.is_none()
            && self.reset_follow_up().await?.is_none()
        {
            if reset.tagged {
                self.client
                    .encryption()
                    .close_identity_attempt_tagged(reset.id, Ended::Superseded)
                    .await
                    .context("closing the reset's attempt")?;
            }
            self.record_identity_reset(None).await?;
        }
        Ok(())
    }

    /// The identity reset this device recorded, see `IDENTITY_RESET`.
    async fn identity_reset(&self) -> Result<Option<IdentityReset>> {
        let value = self
            .client
            .state_store()
            .get_custom_value(IDENTITY_RESET)
            .await
            .context("reading the identity reset")?;
        Ok(value.and_then(|value| crate::util::from_json_slice(&value).ok()))
    }

    async fn record_identity_reset(&self, reset: Option<&IdentityReset>) -> Result<()> {
        let store = self.client.state_store();
        match reset {
            Some(reset) => {
                let value = serde_json::to_vec(reset).context("writing the identity reset")?;
                store
                    .set_custom_value(IDENTITY_RESET, value)
                    .await
                    .context("recording the identity reset")?;
            }
            None => {
                store
                    .remove_custom_value(IDENTITY_RESET)
                    .await
                    .context("forgetting the identity reset")?;
            }
        }
        Ok(())
    }

    /// The recorded reset whose new identity is in place and whose recovery
    /// is not set up yet: this device holds every key of the reset's own
    /// identity, the one its upload carried, which the SDK's archive names
    /// by the reset's ID. A reset the homeserver did not take, or whose
    /// identity another device replaced since, has nothing to finish; nor
    /// has one whose place an identity recovered or imported since took, nor
    /// a record not tied to its attempt. The record comes back with `new`
    /// set to that identity's master key, which what follows (signing,
    /// recovery, cleanup) acts on, never on whatever is in use by then.
    async fn reset_follow_up(&self) -> Result<Option<IdentityReset>> {
        let Some(mut reset) = self.identity_reset().await? else {
            return Ok(None);
        };
        if !reset.tagged {
            return Ok(None);
        }
        let encryption = self.client.encryption();
        if !encryption
            .cross_signing_status()
            .await
            .is_some_and(|status| status.is_complete())
        {
            return Ok(None);
        }
        let current = self.own_master_key().await?;
        let Some(current) = current else {
            return Ok(None);
        };
        let ours = match &reset.new {
            Some(new) => *new == current,
            None => {
                let archive = encryption
                    .identity_archive_state()
                    .await
                    .context("reading the identity archive")?;
                reset.owns(&archive, &current)
            }
        };
        reset.new = Some(current);
        Ok(ours.then_some(reset))
    }

    /// Takes up an identity reset the last run stopped in the middle of:
    /// this device is signed by the new identity, and recovery reads as not
    /// set up until `crypto.enableRecovery` or `crypto.resetIdentity` sets it
    /// up for the new identity.
    pub(super) async fn settle_identity_reset(&self) {
        self.client
            .encryption()
            .wait_for_e2ee_initialization_tasks()
            .await;
        let _resetting = self.resetting.lock().await;
        match self.reset_follow_up().await {
            Ok(Some(reset)) if self.key_kept(&reset).await => {
                // The user kept the new key before the last run stopped: the
                // reset is done.
                if let Err(error) = self.forget_kept_reset(&reset).await {
                    tracing::warn!(error = %error.message, "could not forget a finished reset");
                }
            }
            Ok(Some(_)) => {
                self.reset_unfinished.set(true);
                if let Err(error) = self.sign_this_device().await {
                    tracing::warn!(error = %error.message, "could not sign this device after a reset");
                }
            }
            Ok(None) => {
                // The last run stopped before the reset's keys went out:
                // there is nothing to follow.
                if let Err(error) = self.forget_reset_not_sent().await {
                    tracing::warn!(error = %error.message, "could not forget an unsent reset");
                }
            }
            Err(error) => {
                tracing::warn!(error = %error.message, "could not read an unfinished identity reset");
            }
        }
        self.reset_changed.notify_one();
    }

    /// Forgets the recorded reset if no attempt to upload its keys was made.
    /// The caller holds `resetting`, so no reset command is under way.
    async fn forget_reset_not_sent(&self) -> Result<()> {
        let Some(reset) = self.identity_reset().await? else {
            return Ok(());
        };
        let archive = self
            .client
            .encryption()
            .identity_archive_state()
            .await
            .context("reading the identity archive")?;
        if reset.new.is_none() && reset.nothing_went_out(&archive) {
            self.record_identity_reset(None).await?;
        }
        Ok(())
    }

    /// Where the recorded identity reset stands, and whether an identity this
    /// device did not make replaced the one it had in use, see
    /// `Session::reset_progress`. Read from the record and the SDK's archive
    /// of identities, never from one answer of the homeserver alone.
    async fn read_reset_progress(&self) -> Result<(Option<(ResetProgress, u64)>, bool)> {
        let archive = self
            .client
            .encryption()
            .identity_archive_state()
            .await
            .context("reading the identity archive")?;
        let Some(reset) = self.identity_reset().await? else {
            return Ok((None, archive.replaced));
        };
        let progress = if self.reset_follow_up().await?.is_some() {
            ResetProgress::FinishRecovery
        } else if archive.replaced {
            ResetProgress::ChangedElsewhere
        } else if reset.nothing_went_out(&archive) {
            // Its keys have not gone out yet.
            ResetProgress::Checking
        } else if !reset.attempt_is_ours(&archive) {
            // Nothing ties the record to the archive's latest attempt:
            // Dirac cannot tell which identity the reset made.
            ResetProgress::Unconfirmed
        } else {
            match archive.attempt {
                Some(AttemptState::Ended {
                    why: Ended::Refused | Ended::Cancelled,
                }) => ResetProgress::Refused,
                Some(AttemptState::Ended {
                    why: Ended::Conflict,
                }) => ResetProgress::ChangedElsewhere,
                // Age alone says nothing of who has which identity.
                Some(AttemptState::Ended {
                    why: Ended::Expired,
                }) => ResetProgress::Unconfirmed,
                _ => ResetProgress::Checking,
            }
        };
        Ok((Some((progress, reset.id)), archive.replaced))
    }

    /// Where the recorded identity reset stands, as last read.
    pub(super) fn reset_progress(&self) -> Option<ResetProgress> {
        self.reset.get().map(|(progress, _)| progress)
    }

    /// Reads the reset progress again, for the `session` stream.
    pub(super) async fn refresh_reset_progress(&self) {
        match self.read_reset_progress().await {
            Ok((reset, replaced)) => {
                let progress = reset.map(|(progress, _)| progress);
                self.reset.set_if_not_eq(reset);
                self.identity_replaced.set_if_not_eq(replaced);
                self.reset_unfinished
                    .set_if_not_eq(progress == Some(ResetProgress::FinishRecovery));
            }
            Err(error) => {
                tracing::warn!(error = %error.message, "could not read the reset progress");
            }
        }
    }

    /// Stops following a reset that this device does not hold the identity
    /// of, see `crypto.cancelReset`.
    pub(super) async fn cancel_reset(&self, params: CancelResetParams) -> Result<()> {
        let _resetting = self.resetting.lock().await;
        let recorded = self.identity_reset().await?;
        let Some(recorded) = recorded.filter(|reset| reset.id == params.reset_id) else {
            self.refresh_reset_progress().await;
            return Err(BackendError::new(
                ErrorCode::NotFound,
                "this reset was canceled or replaced meanwhile, in another window",
            ));
        };
        if self.reset_follow_up().await?.is_some() {
            return Err(BackendError::bad_request(
                "this device holds the new identity; set up its recovery instead",
            ));
        }
        // Only the reset's own attempt is closed: one anything else began
        // stays open. A record not tied to an attempt closes none.
        if recorded.tagged {
            self.client
                .encryption()
                .close_identity_attempt_tagged(recorded.id, Ended::Cancelled)
                .await
                .context("canceling the reset")?;
        }
        self.record_identity_reset(None).await?;
        self.staged_reset_key.lock().unwrap().take();
        self.refresh_reset_progress().await;
        Ok(())
    }

    /// The new recovery key of the reset waiting to be kept, as it was
    /// shown, see `crypto.stagedRecoveryKey`.
    pub(super) async fn staged_recovery_key(&self) -> Result<StagedRecoveryKey> {
        let key = self.staged_reset_key.lock().unwrap().clone();
        let waiting = match key.as_ref().and_then(|key| key.change.as_deref()) {
            Some(change) => self.reset_waiting_for(change).await?.is_some(),
            None => false,
        };
        Ok(StagedRecoveryKey {
            key: key.filter(|_| waiting),
        })
    }

    /// Makes the recovery key of the new identity of a recorded reset.
    ///
    /// When the account had recovery, the new key waits beside the old one,
    /// which goes on working with the old key backup until the user kept the
    /// new key (`crypto.keepRecoveryKey`, see `Active::acknowledge_reset`);
    /// the reset stays recorded until then. Without recovery to keep, it is
    /// set up at once and the reset forgotten.
    ///
    /// It acts on the reset's own identity, `reset.new`, which
    /// `reset_follow_up` or the reset itself proved: this device is signed,
    /// and recovery made, only while that identity is the one in use, and
    /// the new recovery holds that identity's keys or nothing.
    async fn finish_identity_reset(
        &self,
        mut reset: IdentityReset,
        passphrase: Option<String>,
    ) -> Result<RecoveryKey> {
        let Some(master) = reset.new.clone() else {
            return Err(BackendError::internal("the reset's identity is not known"));
        };
        // Recorded first, so that what follows, after a restart too, goes by
        // the identity proven now.
        self.record_identity_reset(Some(&reset)).await?;
        self.reset_unfinished.set(true);
        let had_recovery = async {
            self.still_in_use(&master).await?;
            self.sign_this_device().await?;
            self.client
                .encryption()
                .secret_storage()
                .is_enabled()
                .await
                .context("reading the account's recovery")
        };
        let failed = |mut error: BackendError| {
            error.message = format!(
                "the new identity is in place, but setting up its recovery failed: {}",
                error.message
            );
            error
        };
        if had_recovery.await.map_err(failed)? {
            let staged = self
                .client
                .encryption()
                .recovery()
                .stage_key_after_reset_for(&master, passphrase.as_deref())
                .await
                .map_err(|error| failed(recovery_error(error)))?;
            reset.staged = Some(staged.key_id.clone());
            self.record_identity_reset(Some(&reset)).await?;
            let key = RecoveryKey {
                recovery_key: staged.recovery_key.clone(),
                change: Some(staged.key_id.clone()),
            };
            *self.staged_reset_key.lock().unwrap() = Some(key.clone());
            self.refresh_reset_progress().await;
            return Ok(key);
        }
        self.still_in_use(&master).await.map_err(failed)?;
        // The new recovery holds the reset's own identity's keys, or nothing
        // is published (`for_identity`). Once it is published, its key is the
        // account's: the user is shown it, whatever fails after.
        let recovery_key = self
            .recovery_for_new_identity(passphrase, &mut reset, &master)
            .await
            .map_err(failed)?;
        if let Err(error) = self.record_identity_reset(None).await {
            tracing::warn!(error = %error.message, "could not forget a finished reset");
        }
        self.reset_unfinished.set(false);
        self.refresh_reset_progress().await;
        Ok(recovery_key)
    }

    /// Fails unless the identity with the master key `master` is the one in
    /// use, with every key of it.
    async fn still_in_use(&self, master: &str) -> Result<()> {
        let complete = self
            .client
            .encryption()
            .cross_signing_status()
            .await
            .is_some_and(|status| status.is_complete());
        if complete && self.own_master_key().await?.as_deref() == Some(master) {
            return Ok(());
        }
        Err(BackendError::new(
            ErrorCode::Conflict,
            "your identity was changed meanwhile; verify this device to go on",
        ))
    }

    /// The recorded reset whose new recovery key is the one of `change`, and
    /// waits for the user to keep it.
    /// Whether the recorded reset made the recovery key of `change`, whether
    /// or not it still holds its identity.
    pub(super) async fn staged_for_reset(&self, change: &str) -> Result<bool> {
        Ok(self
            .identity_reset()
            .await?
            .is_some_and(|reset| reset.staged.as_deref() == Some(change)))
    }

    pub(super) async fn reset_waiting_for(&self, change: &str) -> Result<Option<IdentityReset>> {
        Ok(self
            .reset_follow_up()
            .await?
            .filter(|reset| reset.staged.as_deref() == Some(change)))
    }

    /// Puts the new recovery of a reset in place, once the user kept its key.
    /// Until then the old key and the old key backup recover what they did.
    ///
    /// Unless the backup is turned off, a new backup is made first, and this
    /// device's room keys go to it. Those only the old backup held come
    /// first: if this device can read the old backup, it takes every key from
    /// it. Only then does the new key replace the old one, and the old backup
    /// is deleted only if everything it held was carried over; otherwise it
    /// stays on the homeserver. The reset is forgotten last, so a failure
    /// leaves it to be acknowledged again.
    pub(super) async fn acknowledge_reset(
        &self,
        mut reset: IdentityReset,
        change: &str,
    ) -> Result<()> {
        // Kept by an earlier call whose end was not heard.
        if self.key_kept(&reset).await {
            return self.forget_kept_reset(&reset).await;
        }
        let recovery = self.client.encryption().recovery();
        let backup_off = self.backup_turned_off().await?;
        if backup_off {
            self.keep_backup_off().await?;
        } else {
            self.new_backup_for_reset(&mut reset).await?;
            recovery
                .restage_backup_key(change)
                .await
                .map_err(key_change_error)?;
        }
        recovery
            .confirm_key(change)
            .await
            .map_err(key_change_error)?;
        self.forget_kept_reset(&reset).await
    }

    /// Whether the user kept the new recovery key of a recorded reset. One
    /// that cannot be read is not.
    async fn key_kept(&self, reset: &IdentityReset) -> bool {
        match self.default_recovery_key().await {
            Ok(default_key) => reset.key_kept(default_key.as_deref()),
            Err(error) => {
                tracing::warn!(error = %error.message, "could not read the default recovery key");
                false
            }
        }
    }

    /// Forgets a reset whose new recovery key the user kept, after deleting
    /// the old key backup it carried: one left behind is only clutter. The
    /// identities the reset replaced, which the SDK keeps archived until
    /// then, go: recovery holds the new one, and the user kept its key.
    async fn forget_kept_reset(&self, reset: &IdentityReset) -> Result<()> {
        if !self.backup_turned_off().await?
            && let Err(error) = self.delete_carried_backup(reset).await
        {
            tracing::warn!(error = %error.message, "could not delete the old key backup");
        }
        // The reset's own identity, as `reset_follow_up` proved it: never
        // whatever is in use by now.
        if let Some(master) = reset.new.clone()
            && let Err(error) = self
                .client
                .encryption()
                .retire_replaced_identities(&master)
                .await
        {
            tracing::warn!(%error, "could not erase the identities the reset replaced");
        }
        self.record_identity_reset(None).await?;
        self.staged_reset_key.lock().unwrap().take();
        self.reset_unfinished.set(false);
        self.refresh_reset_progress().await;
        Ok(())
    }

    /// Drops the new recovery key of a reset that waits to be kept: the old
    /// key keeps opening recovery, which holds the old identity and backup.
    /// The reset stays recorded, and `crypto.enableRecovery` makes a new key
    /// for it.
    pub(super) async fn drop_reset_key(&self, mut reset: IdentityReset) -> Result<()> {
        reset.staged = None;
        self.record_identity_reset(Some(&reset)).await?;
        self.staged_reset_key.lock().unwrap().take();
        Ok(())
    }

    /// Makes the new identity's key backup, unless an earlier attempt made
    /// it, after taking every room key of the old backup if this device can
    /// read it; then waits until this device's room keys are in the new one.
    async fn new_backup_for_reset(&self, reset: &mut IdentityReset) -> Result<()> {
        let backups = self.client.encryption().backups();
        if let Err(error) = backups.follow_server().await {
            tracing::warn!(%error, "could not compare the backup with the server's");
        }
        let current = self.latest_backup_version().await?;
        let in_use = backups.state() == BackupState::Enabled;
        let made_already = in_use && current.is_some() && current != reset.old_backup;
        if !made_already {
            if let Some(old_backup) = reset.old_backup.clone()
                && !reset.carried
                && current.as_deref() == Some(old_backup.as_str())
                && in_use
            {
                // Read before the keys are: one that reaches the old backup
                // while they are moves it.
                let mark = self.backup_mark(&old_backup).await?;
                let restored = self.restore_backup().await?;
                let still_current =
                    self.latest_backup_version().await?.as_deref() == Some(old_backup.as_str());
                if restored.failed == 0 && mark.is_some() && still_current {
                    reset.carried = true;
                    reset.carried_mark = mark;
                    self.record_identity_reset(Some(reset)).await?;
                } else {
                    tracing::warn!(
                        failed = restored.failed,
                        "some room keys of the old backup could not be read; it stays"
                    );
                }
            }
            backups
                .create()
                .await
                .context("making the new key backup")?;
        }
        // A backup made before the identity, as at the first login, is
        // signed only by its device: the new identity signs it before the
        // reset ends, so that no device has to wait for this one to trust
        // it. A new backup is signed already when it is made.
        self.sign_backup_with_identity().await;
        backups
            .wait_for_steady_state()
            .await
            .map_err(|error| BackendError::internal(format!("filling the new key backup: {error}")))
    }

    /// Has the identity sign the current key backup if it has not. One
    /// that fails is only logged: the restore that follows the backup
    /// looks again, at its next look.
    async fn sign_backup_with_identity(&self) {
        let backups = self.client.encryption().backups();
        if let Err(error) = backups.sign_current_with_identity().await {
            tracing::warn!(%error, "the identity could not sign the key backup");
        }
    }

    /// Deletes the old key backup of a reset, once the new one holds every
    /// room key it held. It is read again right before: one that another
    /// device put a key in since stays, as that key may be in it alone.
    async fn delete_carried_backup(&self, reset: &IdentityReset) -> Result<()> {
        let Some(old_backup) = reset.old_backup.as_deref() else {
            return Ok(());
        };
        let latest = self.latest_backup_version().await?;
        let now = self.backup_mark(old_backup).await?;
        if now.is_none() {
            return Ok(());
        }
        match reset.old_backup_to_delete(latest.as_deref(), now.as_ref()) {
            Some(old_backup) => self.delete_backup_version(old_backup.to_owned()).await,
            None => {
                tracing::info!(
                    old_backup,
                    "keeping the old key backup, which may hold keys the new one does not"
                );
                Ok(())
            }
        }
    }

    /// Sets recovery up, with a key backup unless the user turned the
    /// backup off, here or in another client. The SDK would otherwise make
    /// one and record the backup as turned on.
    pub(super) async fn enable_recovery(
        &self,
        params: EnableRecoveryParams,
    ) -> Result<RecoveryKey> {
        let _resetting = self.resetting.lock().await;
        // Recovery for the new identity of a reset that stopped before it.
        if let Some(reset) = self.reset_follow_up().await? {
            return self.finish_identity_reset(reset, params.passphrase).await;
        }
        // Only a device verified now holds the identity's keys to put in
        // secret storage: one that is not would set up a recovery key that
        // verifies nothing. Read here, whatever the page showed.
        if self.own_device_verified().await != Some(true) {
            return Err(unverified_recovery());
        }
        // Set up meanwhile in another window or on another device, which the
        // page may not have heard of yet: the user was shown the key there,
        // and a second one would put it out of use without a word. Asked of
        // the homeserver, whatever this device knew.
        if self
            .client
            .encryption()
            .secret_storage()
            .is_enabled()
            .await
            .context("reading the account's recovery")?
        {
            return Err(BackendError::new(
                ErrorCode::Conflict,
                "Recovery is already set up for your account, and the Recovery Key you were shown \
                 then stays in use. If you did not save it, choose Change Recovery Key in the \
                 settings under Devices.",
            ));
        }
        if self.backup_turned_off().await? {
            return self.recovery_without_backup(params.passphrase, None).await;
        }
        let recovery = self.client.encryption().recovery();
        let enable = recovery.enable();
        let recovery_key = match params.passphrase.as_deref() {
            Some(passphrase) => enable.with_passphrase(passphrase).await,
            None => enable.await,
        }
        .map_err(recovery_error)?;
        Ok(RecoveryKey {
            recovery_key,
            change: None,
        })
    }

    /// Replaces the account's identity, then sets recovery up for the new
    /// one.
    ///
    /// The homeserver is asked to take the new identity first, and may want
    /// the password for it. Without the password, or with a wrong one, the
    /// command fails, nothing on the homeserver has changed, and the device
    /// keeps the old identity's keys (our SDK fork puts them back,
    /// see `backend/sdk`). Only once the new identity is there do the old
    /// key backup and recovery go, whose keys went with the old identity's
    /// secrets. If setting recovery up fails after that, the next call only
    /// tries recovery again, also after a restart: the reset is recorded in
    /// the store before the homeserver is asked, see `IDENTITY_RESET`, and
    /// `crypto.enableRecovery` finishes it too. The old key backup stays
    /// until the new one is in use.
    ///
    /// A call that waited for another one to reset the identity fails
    /// `conflict`: the identity it was asked for is there, and a second
    /// reset would make the recovery key the first one returned useless.
    pub(super) async fn reset_identity(
        &self,
        params: ResetIdentityParams,
        asker: &Asker,
    ) -> Result<RecoveryKey> {
        let done_before = self.resets_done.load(Ordering::SeqCst);
        let _resetting = self.resetting.lock().await;
        if self.resets_done.load(Ordering::SeqCst) != done_before {
            return Err(BackendError::new(
                ErrorCode::Conflict,
                "Device verification was reset a moment ago, in another window. Save the \
                 Recovery Key shown there.",
            ));
        }
        // The notice's reset: only while the damage it was offered for is
        // still there, as the homeserver answers now.
        if params.only_if_damaged && !still_damaged(self).await {
            return Err(BackendError::new(
                ErrorCode::Conflict,
                "Your encryption identity is no longer reported as damaged, so nothing was reset.",
            ));
        }
        let reset = match self.reset_follow_up().await? {
            Some(reset) => reset,
            None => {
                // Another reset's keys may be on their way to the homeserver:
                // one more would race with them, whichever it took last.
                if let (Some((ResetProgress::Checking, _)), _) = self.read_reset_progress().await? {
                    self.refresh_reset_progress().await;
                    return Err(BackendError::new(
                        ErrorCode::Conflict,
                        "Your homeserver has not confirmed the last reset yet. Cancel it in \
                         Settings before starting another.",
                    ));
                }
                // A first setup is for an account the homeserver serves no
                // identity of, as it answers now: one that has an identity
                // is reset only from the reset's own warning.
                // Tied to its own upload attempt by its ID, which the SDK
                // records with the attempt before the keys go out, and by
                // the number of attempts before it.
                let attempts_before = self
                    .client
                    .encryption()
                    .identity_archive_state()
                    .await
                    .context("reading the identity archive")?
                    .generation;
                let mut reset = IdentityReset {
                    replaced: self.own_master_key().await?,
                    old_backup: self.latest_backup_version().await?,
                    id: new_reset_id(),
                    tagged: true,
                    attempts_before: Some(attempts_before),
                    ..IdentityReset::default()
                };
                self.record_identity_reset(Some(&reset)).await?;
                self.refresh_reset_progress().await;
                let first_setup = params.first_setup == Some(true);
                if let Err(error) = self.replace_identity(asker, reset.id, first_setup).await {
                    // Nothing to finish once the homeserver refused the new
                    // identity, the user gave up on its questions, or no
                    // upload went out. After a failure without its answer,
                    // the SDK may still find it there.
                    if refused(&error) && self.reset_follow_up().await?.is_none() {
                        self.record_identity_reset(None).await?;
                    } else {
                        self.forget_reset_not_sent().await?;
                    }
                    self.refresh_reset_progress().await;
                    self.reset_changed.notify_one();
                    return Err(error);
                }
                // The identity in use now is the reset's only if it is the one
                // its own attempt carried: another one is never taken for it.
                let archive = self
                    .client
                    .encryption()
                    .identity_archive_state()
                    .await
                    .context("reading the identity archive")?;
                let Some(new) = self
                    .own_master_key()
                    .await?
                    .filter(|current| reset.owns(&archive, current))
                else {
                    self.refresh_reset_progress().await;
                    return Err(BackendError::new(
                        ErrorCode::Conflict,
                        "your identity was changed on another device meanwhile; verify this \
                         device to go on",
                    ));
                };
                reset.new = Some(new);
                self.record_identity_reset(Some(&reset)).await?;
                reset
            }
        };
        let recovery_key = self.finish_identity_reset(reset, params.passphrase).await?;
        self.resets_done.fetch_add(1, Ordering::SeqCst);
        Ok(recovery_key)
    }

    /// The master key of the account's identity as this device knows it.
    async fn own_master_key(&self) -> Result<Option<String>> {
        let identity = self
            .client
            .encryption()
            .get_user_identity(&self.user_id)
            .await
            .map_err(|error| {
                BackendError::internal(format!("reading the account's identity: {error}"))
            })?;
        Ok(identity.and_then(|identity| {
            identity
                .master_key()
                .get_first_key()
                .map(|key| key.to_base64())
        }))
    }

    /// The master key of the account's identity as the homeserver has it
    /// now, if the account has one.
    async fn master_key_on_homeserver(&self) -> Result<Option<String>> {
        let identity = self
            .client
            .encryption()
            .request_user_identity(&self.user_id)
            .await
            .context("asking for the account's identity")?;
        Ok(identity.and_then(|identity| {
            identity
                .master_key()
                .get_first_key()
                .map(|key| key.to_base64())
        }))
    }

    /// Has the homeserver take a new identity, whose keys this device holds,
    /// as the upload attempt named `tag` in the SDK's archive.
    ///
    /// With `first_setup`, the account's first identity: the SDK asks the
    /// homeserver in the turn the keys are then made in, and refuses if it
    /// serves any key of the account or cannot say; it never replaces one.
    async fn replace_identity(&self, asker: &Asker, tag: u64, first_setup: bool) -> Result<()> {
        let encryption = self.client.encryption();
        // A device that has just started may still be setting its encryption
        // up, which would race with the reset.
        encryption.wait_for_e2ee_initialization_tasks().await;
        let before = self.master_key_on_homeserver().await;

        let handle = if first_setup {
            match encryption
                .set_up_cross_signing_tagged(tag)
                .await
                .context("asking for the account's identity")?
            {
                Some(handle) => handle,
                None => {
                    return Err(BackendError::new(
                        ErrorCode::Conflict,
                        "Your account has device verification already, or your homeserver \
                         could not say: verify this device with another one or with your \
                         Recovery Key, or reset device verification.",
                    ));
                }
            }
        } else {
            encryption
                .reset_cross_signing_tagged(tag)
                .await
                .context("making the new identity")?
        };
        let failed = match handle {
            Some(handle) => match self.confirm_reset(&handle, asker).await {
                Ok(()) => None,
                Err(error) => {
                    // Our SDK fork keeps the new identity aside until the
                    // homeserver takes it. Only an upload the homeserver
                    // certainly did not take is canceled: the user gave up,
                    // or it was refused. One whose answer was lost stays
                    // open, and the SDK puts its keys in use once an answer
                    // serves them, after a restart too; `resetProgress`
                    // follows it.
                    if refused(&error) {
                        handle.cancel().await;
                    }
                    Some(error)
                }
            },
            None => None,
        };
        // Ask for the account's keys as they are now, and see that this device
        // holds the private half of them. They stay when a key query crosses
        // the reset, and our SDK fork keeps them also when the answer to one
        // arrives after the homeserver took the new identity (see
        // `backend/sdk`).
        let after = self.master_key_on_homeserver().await;
        if let Some(error) = failed {
            // What comes after the homeserver took the new identity can fail
            // as well, such as uploading this device's signature. The reset
            // has happened then, and recovery is next.
            let taken = matches!(
                (&before, &after),
                (Ok(before), Ok(Some(after))) if before.as_ref() != Some(after)
            );
            if !taken {
                return Err(error);
            }
            tracing::warn!(
                error = %error.message,
                "the homeserver took the new identity, but the reset failed after that"
            );
        } else if let Err(error) = &after {
            tracing::debug!(error = %error.message, "could not query the new identity");
        }
        if !encryption
            .cross_signing_status()
            .await
            .is_some_and(|status| status.is_complete())
        {
            // No identity is in use here: the answers so far serve an
            // identity this device did not make, or one the reset replaced,
            // as a homeserver may for a while. The SDK keeps the new keys
            // archived, and puts them in use once an answer serves them;
            // `resetProgress` follows that.
            self.refresh_reset_progress().await;
            return Err(match self.reset_progress() {
                Some(ResetProgress::ChangedElsewhere) => BackendError::new(
                    ErrorCode::Conflict,
                    "your identity was changed on another device meanwhile; verify this \
                     device to go on",
                ),
                _ => BackendError::new(
                    ErrorCode::Network,
                    "the homeserver has not confirmed the new identity yet; Dirac keeps checking",
                ),
            });
        }
        Ok(())
    }

    /// Has this device signed by the new identity, if it is not already:
    /// the reset uploads the signature, but that can fail once the homeserver
    /// has the new identity.
    async fn sign_this_device(&self) -> Result<()> {
        let encryption = self.client.encryption();
        let device = encryption
            .get_own_device()
            .await
            .map_err(|error| {
                BackendError::internal(format!("reading this device's keys: {error}"))
            })?
            .ok_or_else(|| BackendError::internal("this device has no keys"))?;
        if device.is_cross_signed_by_owner() {
            return Ok(());
        }
        device.verify().await.map_err(|error| match error {
            matrix_sdk::encryption::identities::ManualVerifyError::Http(error) => {
                error.into_backend_error()
            }
            error => BackendError::internal(format!("signing this device: {error}")),
        })?;
        // The device's keys as the homeserver has them now, signature
        // included, which is what makes it count as verified here.
        encryption
            .request_user_identity(&self.user_id)
            .await
            .context("asking for this device's keys")?;
        Ok(())
    }

    /// Whether the user turned the key backup off, here or in another client.
    async fn backup_turned_off(&self) -> Result<bool> {
        let account = self.client.account();
        let fetch = |event_type: &'static str| {
            let account = account.clone();
            async move {
                Ok::<_, BackendError>(
                    account
                        .fetch_account_data(GlobalAccountDataEventType::from(event_type))
                        .await
                        .context("reading the key backup setting")?
                        .and_then(|raw| raw.deserialize_as::<Value>().ok()),
                )
            }
        };
        if let Some(enabled) = fetch(KEY_BACKUP)
            .await?
            .and_then(|content| content["enabled"].as_bool())
        {
            return Ok(!enabled);
        }
        Ok(fetch(BACKUP_DISABLED)
            .await?
            .is_some_and(|content| content["disabled"] == true))
    }

    /// Sets recovery up for the new identity, with a new key backup unless
    /// the user turned the backup off.
    async fn recovery_for_new_identity(
        &self,
        passphrase: Option<String>,
        reset: &mut IdentityReset,
        master: &str,
    ) -> Result<RecoveryKey> {
        if self.backup_turned_off().await? {
            return self.recovery_without_backup(passphrase, Some(master)).await;
        }
        self.recovery_with_new_backup(passphrase, reset, master)
            .await
    }

    /// Records the key backup as turned off in its unstable form too, which
    /// the SDK reads to count recovery without a backup as complete.
    async fn keep_backup_off(&self) -> Result<()> {
        let content = Raw::new(&json!({ "disabled": true }))
            .context("writing the key backup setting")?
            .cast_unchecked();
        self.client
            .account()
            .set_account_data_raw(GlobalAccountDataEventType::from(BACKUP_DISABLED), content)
            .await
            .context("keeping the key backup off")?;
        self.restoring.clear_recovery_error();
        Ok(())
    }

    /// Recovery that holds the identity's keys only. The SDK counts it as
    /// complete only while it reads the backup as turned off; the setting
    /// is written in its unstable form too, for clients that read only that.
    async fn recovery_without_backup(
        &self,
        passphrase: Option<String>,
        identity: Option<&str>,
    ) -> Result<RecoveryKey> {
        self.keep_backup_off().await?;
        let recovery = self.client.encryption().recovery();
        let reset = recovery.reset_key();
        let reset = match identity {
            Some(master) => reset.for_identity(master),
            None => reset,
        };
        let recovery_key = match passphrase.as_deref() {
            Some(passphrase) => reset.with_passphrase(passphrase).await,
            None => reset.await,
        }
        .map_err(recovery_error)?;
        Ok(RecoveryKey {
            recovery_key,
            change: None,
        })
    }

    /// Sets recovery up anew with a new key backup, for an account that had
    /// no recovery, then deletes the old identity's backup once the new one
    /// holds its room keys, see `Active::new_backup_for_reset`.
    async fn recovery_with_new_backup(
        &self,
        passphrase: Option<String>,
        reset: &mut IdentityReset,
        master: &str,
    ) -> Result<RecoveryKey> {
        self.new_backup_for_reset(reset).await?;
        let recovery = self.client.encryption().recovery();
        let enable = recovery.enable().for_identity(master);
        let recovery_key = match passphrase.as_deref() {
            Some(passphrase) => enable.with_passphrase(passphrase).await,
            None => enable.await,
        }
        .map_err(recovery_error)?;
        // The key is the account's now: the old backup that stays is only
        // clutter, never a reason to keep the key from the user.
        if let Err(error) = self.delete_carried_backup(reset).await {
            tracing::warn!(error = %error.message, "could not delete the old key backup");
        }
        Ok(RecoveryKey {
            recovery_key,
            change: None,
        })
    }

    /// Has the user answer the homeserver's questions before it takes the
    /// new identity.
    async fn confirm_reset(&self, handle: &CrossSigningResetHandle, asker: &Asker) -> Result<()> {
        let info = match handle.auth_type() {
            CrossSigningResetAuthType::Uiaa(info) => info.auth_info().clone(),
            CrossSigningResetAuthType::OAuth(_) => {
                return Err(BackendError::new(
                    ErrorCode::Unsupported,
                    "the homeserver wants the reset approved in the account's settings",
                ));
            }
        };
        self.uia(asker)
            .run_after(info, |auth| async move {
                match handle.auth(auth).await {
                    Ok(true) => Ok(()),
                    // Only this call uses the handle, so nothing else
                    // canceled the reset or completed it.
                    Ok(false) => Err(Refusal::Failed(BackendError::new(
                        ErrorCode::Cancelled,
                        "the reset was canceled",
                    ))),
                    Err(error) => Err(Refusal::from_sdk(error)),
                }
            })
            .await
    }

    pub(super) async fn export_keys(
        &self,
        params: ExportKeysParams,
        host: &Arc<dyn Host>,
    ) -> Result<ExportedKeys> {
        if params.passphrase.is_empty() {
            return Err(BackendError::bad_request("an export needs a passphrase"));
        }
        let encryption = self.client.encryption();
        let data = if host.derives_key_exports() {
            encryption
                .export_room_keys_to_string_with(derivation(host, params.passphrase), |_| true)
                .await
        } else {
            encryption
                .export_room_keys_to_string(&params.passphrase, |_| true)
                .await
        }
        .context("exporting the room keys")?;
        match params.into {
            // The apps save it from there; the UI never holds it.
            Some(file) => {
                host.fill_file(&file.id, data.into_bytes())
                    .await
                    .map_err(BackendError::not_found)?;
                Ok(ExportedKeys { data: None })
            }
            None => Ok(ExportedKeys { data: Some(data) }),
        }
    }

    /// Imports a key export, from the file the host was handed.
    pub(super) async fn import_keys(
        &self,
        params: ImportKeysParams,
        data: Vec<u8>,
        host: &Arc<dyn Host>,
    ) -> Result<ImportedKeys> {
        let encryption = self.client.encryption();
        let export = String::from_utf8(data)
            .map_err(|_| BackendError::bad_request("not a key export file"))?;
        let result = if host.derives_key_exports() {
            encryption
                .import_room_keys_from_string_with(export, derivation(host, params.passphrase))
                .await
        } else {
            encryption
                .import_room_keys_from_string(export, &params.passphrase)
                .await
        };
        let result = result.map_err(import_error)?;
        Ok(ImportedKeys {
            imported: result.imported_count.try_into().unwrap_or(u32::MAX),
            total: result.total_count.try_into().unwrap_or(u32::MAX),
        })
    }
}

#[cfg(test)]
mod tests {
    use dirac_protocol::{BackendError, ErrorCode, MatrixErrorInfo};
    use matrix_sdk::encryption::identity_archive::{ArchiveState, AttemptState};

    use super::{BackupMark, IdentityReset, new_reset_id, refused};

    /// Resets started at once, in two windows, or after a clock was set
    /// back, have two IDs, so a command for one never names the other; and
    /// the page reads each exactly.
    #[test]
    fn no_two_resets_have_one_id() {
        let ids: Vec<u64> = (0..1000).map(|_| new_reset_id()).collect();
        let distinct: std::collections::BTreeSet<u64> = ids.iter().copied().collect();
        assert_eq!(distinct.len(), ids.len(), "each ID is new");
        assert!(ids.iter().all(|id| *id != 0 && *id < 1 << 53));
    }

    /// The archive with its latest attempt tagged `tag` and carrying the
    /// master key `attempt_master`.
    fn archive(tag: Option<u64>, attempt_master: Option<&str>) -> ArchiveState {
        ArchiveState {
            attempt: Some(AttemptState::Dispatched),
            generation: 5,
            attempt_master: attempt_master.map(str::to_owned),
            replaced: false,
            attempt_tag: tag,
        }
    }

    /// A reset owns only the identity its own upload carried, which the
    /// archive names by the reset's ID: not one recovered or imported since,
    /// nor a later attempt's, whatever was begun after a crash; and a record
    /// not tied to its attempt owns none.
    #[test]
    fn a_reset_owns_only_the_identity_its_attempt_carried() {
        let reset = IdentityReset {
            replaced: Some("old".to_owned()),
            id: 42,
            tagged: true,
            ..IdentityReset::default()
        };
        assert!(reset.owns(&archive(Some(42), Some("new")), "new"));
        assert!(
            !reset.owns(&archive(Some(42), Some("new")), "recovered"),
            "another identity than the attempt's"
        );
        assert!(
            !reset.owns(&archive(None, Some("setup")), "setup"),
            "an attempt something else began, such as a setup after a crash"
        );
        assert!(
            !reset.owns(&archive(Some(43), Some("later")), "later"),
            "a later reset's attempt"
        );
        assert!(
            !reset.owns(&archive(Some(42), None), "new"),
            "no attempt master"
        );
        // A record from before the archive tagged attempts: nothing ties it
        // to an identity, so it owns none.
        let earlier = IdentityReset {
            tagged: false,
            ..reset.clone()
        };
        assert!(!earlier.owns(&archive(Some(42), Some("new")), "new"));
        assert!(!earlier.owns(&archive(None, Some("another")), "another"));
    }

    /// The tag alone does not make an attempt the reset's: one counted
    /// before the reset was recorded is not its own, as when a clock set back
    /// would repeat an ID (the ID is random now, the count stays beside it).
    #[test]
    fn an_attempt_from_before_the_record_is_not_the_reset_s() {
        let reset = IdentityReset {
            id: 42,
            tagged: true,
            attempts_before: Some(5),
            ..IdentityReset::default()
        };
        assert!(!reset.owns(&archive(Some(42), Some("earlier")), "earlier"));
        let later = ArchiveState {
            generation: 6,
            ..archive(Some(42), Some("new"))
        };
        assert!(reset.owns(&later, "new"));
    }

    /// A reset none of whose keys went out has nothing to follow: the
    /// archive's latest attempt is not its own.
    #[test]
    fn nothing_went_out_until_the_archive_has_the_reset_s_attempt() {
        let reset = IdentityReset {
            id: 42,
            tagged: true,
            ..IdentityReset::default()
        };
        assert!(reset.nothing_went_out(&archive(None, Some("setup"))));
        assert!(!reset.nothing_went_out(&archive(Some(42), Some("new"))));
        assert!(
            !IdentityReset::default().nothing_went_out(&archive(None, None)),
            "a record not tied to its attempt may have sent one"
        );
    }

    /// Only a failure that certainly put nothing on the homeserver cancels
    /// the reset's attempt: a lost answer leaves it open.
    #[test]
    fn only_a_certain_refusal_cancels_the_attempt() {
        let matrix = |status| {
            let mut error = BackendError::new(ErrorCode::Matrix, "refused");
            error.matrix = Some(MatrixErrorInfo {
                errcode: "M_UNKNOWN".to_owned(),
                status,
                retry_after_ms: None,
            });
            error
        };
        assert!(refused(&BackendError::new(ErrorCode::Cancelled, "gave up")));
        assert!(refused(&BackendError::new(ErrorCode::Unsupported, "OAuth")));
        assert!(refused(&matrix(400)));
        assert!(!refused(&BackendError::new(
            ErrorCode::Network,
            "no answer"
        )));
        assert!(!refused(&matrix(502)), "a gateway may have passed it on");
        assert!(!refused(&BackendError::internal("timed out")));
    }

    /// A reset whose new key is the default one is done, also when the run
    /// that kept it stopped before forgetting it.
    #[test]
    fn a_reset_is_done_once_its_key_is_the_default() {
        let reset = |staged: Option<&str>| IdentityReset {
            staged: staged.map(str::to_owned),
            ..IdentityReset::default()
        };
        assert!(reset(Some("new")).key_kept(Some("new")));
        assert!(!reset(Some("new")).key_kept(Some("old")), "not kept yet");
        assert!(!reset(Some("new")).key_kept(None), "recovery is off");
        assert!(!reset(None).key_kept(None), "no key was shown yet");
        assert!(!reset(None).key_kept(Some("old")), "no key was shown yet");
    }

    /// The old key backup goes only as the homeserver had it when its keys
    /// were carried, and only once it is not the one in use.
    #[test]
    fn an_old_backup_goes_only_as_it_was_carried() {
        let mark = |etag: &str, count| BackupMark {
            etag: etag.to_owned(),
            count,
        };
        let carried = IdentityReset {
            old_backup: Some("1".to_owned()),
            carried: true,
            carried_mark: Some(mark("e1", 10)),
            ..IdentityReset::default()
        };
        assert_eq!(
            carried.old_backup_to_delete(Some("2"), Some(&mark("e1", 10))),
            Some("1")
        );
        // Another device put a key in it since.
        assert_eq!(
            carried.old_backup_to_delete(Some("2"), Some(&mark("e2", 11))),
            None
        );
        // A key replaced another: the count is the same, the etag is not.
        assert_eq!(
            carried.old_backup_to_delete(Some("2"), Some(&mark("e2", 10))),
            None
        );
        // Still the backup in use.
        assert_eq!(
            carried.old_backup_to_delete(Some("1"), Some(&mark("e1", 10))),
            None
        );
        // Not carried, or carried before the homeserver was asked.
        let not_carried = IdentityReset {
            carried: false,
            ..carried.clone()
        };
        assert_eq!(
            not_carried.old_backup_to_delete(Some("2"), Some(&mark("e1", 10))),
            None
        );
        let unmarked = IdentityReset {
            carried_mark: None,
            ..carried.clone()
        };
        assert_eq!(unmarked.old_backup_to_delete(Some("2"), None), None);
    }

    /// The cross-signing keys of `@me:example.org` as a homeserver serves
    /// them, made with fresh keys: the subkeys signed by the master key, or,
    /// `broken`, the user-signing key's signature made by another key.
    fn identity(broken: bool) -> serde_json::Value {
        use matrix_sdk_base::crypto::vodozemac::Ed25519SecretKey;

        const ME: &str = "@me:example.org";
        let master = Ed25519SecretKey::new();
        let other = Ed25519SecretKey::new();
        let master_id = format!("ed25519:{}", master.public_key().to_base64());
        let key = |usage: &str, secret: &Ed25519SecretKey| {
            let public = secret.public_key().to_base64();
            serde_json::json!({
                "user_id": ME,
                "usage": [usage],
                "keys": { format!("ed25519:{public}"): public },
            })
        };
        let signed = |mut subkey: serde_json::Value, by: &Ed25519SecretKey| {
            let json = super::signed_json(&subkey).unwrap();
            let signature = by.sign(json.as_bytes()).to_base64();
            subkey["signatures"] = serde_json::json!({ ME: { master_id.clone(): signature } });
            subkey
        };
        serde_json::json!({
            "device_keys": { ME: {} },
            "failures": {},
            "master_keys": { ME: key("master", &master) },
            "self_signing_keys": {
                ME: signed(key("self_signing", &Ed25519SecretKey::new()), &master),
            },
            "user_signing_keys": {
                ME: signed(
                    key("user_signing", &Ed25519SecretKey::new()),
                    if broken { &other } else { &master },
                ),
            },
        })
    }

    /// An answer as the check reads it: the keys of `body` under `names`,
    /// and the failures of `failed`.
    fn answer(
        body: &serde_json::Value,
        names: &[&str],
        failed: &[&str],
    ) -> matrix_sdk::ruma::api::client::keys::get_keys::v3::Response {
        use matrix_sdk::ruma::{api::client::keys::get_keys, user_id};
        let me = user_id!("@me:example.org");
        let mut response = get_keys::v3::Response::new();
        for name in names {
            let raw = matrix_sdk::ruma::serde::Raw::from_json(
                serde_json::value::to_raw_value(&body[name]["@me:example.org"]).unwrap(),
            );
            let map = match *name {
                "master_keys" => &mut response.master_keys,
                "self_signing_keys" => &mut response.self_signing_keys,
                _ => &mut response.user_signing_keys,
            };
            map.insert(me.to_owned(), raw);
        }
        for server in failed {
            response
                .failures
                .insert((*server).to_owned(), serde_json::json!({ "status": 503 }));
        }
        response
    }

    const ALL: [&str; 3] = ["master_keys", "self_signing_keys", "user_signing_keys"];

    /// Only a complete identity that does not validate is damaged: a
    /// healthy one, part of one, none, and an answer that could not say
    /// are not, whatever else they hold.
    #[test]
    fn only_an_identity_that_fails_validation_is_damaged() {
        use matrix_sdk::ruma::user_id;

        use super::{Served, served_identity};

        let me = user_id!("@me:example.org");
        let healthy = identity(false);
        let broken = identity(true);
        assert_eq!(
            served_identity(&answer(&healthy, &ALL, &[]), me),
            Served::Valid
        );
        assert_eq!(
            served_identity(&answer(&broken, &ALL, &[]), me),
            Served::Invalid
        );
        // A master key that is not a key at all.
        let mut garbled = healthy.clone();
        garbled["master_keys"]["@me:example.org"]["keys"] =
            serde_json::json!({ "ed25519:x": "not a key" });
        assert_eq!(
            served_identity(&answer(&garbled, &ALL, &[]), me),
            Served::Invalid
        );
        // Part of an identity, as while a client uploads it a key at a time.
        for names in [
            &["master_keys"][..],
            &["master_keys", "self_signing_keys"],
            &["self_signing_keys", "user_signing_keys"],
        ] {
            assert_eq!(
                served_identity(&answer(&broken, names, &[]), me),
                Served::Incomplete,
                "{names:?}"
            );
        }
        assert_eq!(
            served_identity(&answer(&broken, &[], &[]), me),
            Served::Nothing
        );
        // Our homeserver failed: nothing is known, keys or not.
        assert_eq!(
            served_identity(&answer(&broken, &ALL, &["example.org"]), me),
            Served::Unknown
        );
        assert_eq!(
            served_identity(&answer(&broken, &[], &["example.org"]), me),
            Served::Unknown
        );
        // Another server's failure says nothing of ours.
        assert_eq!(
            served_identity(&answer(&healthy, &ALL, &["elsewhere.example"]), me),
            Served::Valid
        );
    }

    const IDENTITY_TEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

    async fn wait_for_damage(active: &super::Active, damaged: bool, message: &str) {
        let mut damage = active.identity_damaged.subscribe_reset();
        tokio::time::timeout(IDENTITY_TEST_TIMEOUT, async {
            while active.identity_damaged.get() != damaged {
                damage.next().await.expect("the damage observer is open");
            }
        })
        .await
        .expect(message);
    }

    /// Remains healthy through four more answers of the current kind.
    async fn stays_healthy(
        active: &super::Active,
        mut replies: tokio::sync::watch::Receiver<usize>,
    ) {
        let mut damage = active.identity_damaged.subscribe_reset();
        assert!(
            !active.identity_damaged.get(),
            "a healthy identity was said to be damaged"
        );
        let until = *replies.borrow_and_update() + 4;
        tokio::time::timeout(IDENTITY_TEST_TIMEOUT, async {
            while *replies.borrow_and_update() < until {
                tokio::select! {
                    reply = replies.changed() => reply.expect("the homeserver is running"),
                    value = damage.next() => {
                        assert_eq!(value, Some(false), "a healthy identity was said to be damaged");
                    }
                }
            }
        })
        .await
        .expect("the homeserver did not answer again");
        assert!(
            !active.identity_damaged.get(),
            "a healthy identity was said to be damaged"
        );
    }

    /// What a login is told as the homeserver's answers about its identity
    /// change: nothing while they could not say, serve part of an identity
    /// or a healthy one served late; damaged once a complete identity that
    /// does not validate is served, and again healthy once it is not.
    /// Nothing replaces what the homeserver serves.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_identity_is_said_damaged_only_while_it_fails_validation() {
        let served = std::sync::Arc::new(std::sync::Mutex::new(answer_json(
            &identity(true),
            &ALL,
            &["example.org"],
        )));
        let serving = served.clone();
        let (answered, replies) = tokio::sync::watch::channel(0);
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(move |received| {
            (received.method == "POST" && received.path == "/_matrix/client/v3/keys/query").then(
                || {
                    let reply = serving.lock().unwrap();
                    answered.send_modify(|count| *count += 1);
                    (200, reply.clone())
                },
            )
        })
        .await;
        // Our homeserver failed, with keys in the answer.
        stays_healthy(&active, replies.clone()).await;
        // Part of an identity.
        *served.lock().unwrap() = answer_json(&identity(true), &["master_keys"], &[]);
        stays_healthy(&active, replies.clone()).await;
        // Damaged.
        *served.lock().unwrap() = answer_json(&identity(true), &ALL, &[]);
        wait_for_damage(&active, true, "the identity was not said to be damaged").await;
        // Repaired on the homeserver, as by a reset on another device.
        *served.lock().unwrap() = answer_json(&identity(false), &ALL, &[]);
        wait_for_damage(&active, false, "the repaired identity stayed damaged").await;
        stays_healthy(&active, replies).await;
        assert!(
            !log.lock()
                .unwrap()
                .iter()
                .any(|request| request.contains("/keys/device_signing/upload")),
            "the identity was replaced: {:?}",
            log.lock().unwrap()
        );
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The identity of a new account is noticed as soon as it is set up,
    /// whatever woke the check of what the homeserver serves just before.
    /// Until then the first device does not count as verified.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_identity_set_up_right_after_a_wake_is_noticed_at_once() {
        use std::{
            sync::{
                Arc,
                atomic::{AtomicBool, Ordering::SeqCst},
            },
            time::Duration,
        };

        const SIGNING: &str = "/_matrix/client/v3/keys/device_signing/upload";
        // The login's own setup is refused, for the check to find nothing
        // before the identity is there.
        let refused = Arc::new(AtomicBool::new(false));
        let accepting = Arc::new(AtomicBool::new(false));
        let (account, active, dir, _) = crate::account::auth::tests::signed_in({
            let (refused, accepting) = (refused.clone(), accepting.clone());
            move |received| match (received.method.as_str(), received.path.as_str()) {
                ("POST", "/_matrix/client/v3/keys/upload") => {
                    Some((200, serde_json::json!({ "one_time_key_counts": {} })))
                }
                ("POST", "/_matrix/client/v3/keys/query") => {
                    Some((200, serde_json::json!({ "device_keys": {} })))
                }
                ("POST", SIGNING) if accepting.load(SeqCst) => Some((200, serde_json::json!({}))),
                ("POST", SIGNING) => {
                    refused.store(true, SeqCst);
                    Some((
                        403,
                        serde_json::json!({ "errcode": "M_FORBIDDEN", "error": "no" }),
                    ))
                }
                ("POST", "/_matrix/client/v3/keys/signatures/upload") => {
                    Some((200, serde_json::json!({ "failures": {} })))
                }
                _ => None,
            }
        })
        .await;
        let wait = async |limit, what: &str, met: &dyn Fn() -> bool| {
            tokio::time::timeout(limit, async {
                while !met() {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .expect(what);
        };
        wait(IDENTITY_TEST_TIMEOUT, "no identity is served yet", &|| {
            refused.load(SeqCst) && active.identity_missing.get()
        })
        .await;
        active.looked_at_keys();
        // For the check to take the wake up before the identity changes.
        tokio::time::sleep(Duration::from_millis(50)).await;
        accepting.store(true, SeqCst);
        {
            let _resetting = active.resetting.lock().await;
            active
                .client
                .encryption()
                .bootstrap_cross_signing(None)
                .await
                .expect("the identity is set up");
        }
        wait(
            super::ASK_AGAIN / 3,
            "the identity is noticed at once",
            &|| !active.identity_missing.get(),
        )
        .await;
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Whatever wakes the check while it confirms a damaged identity, the
    /// second answer is asked for in its own time.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_wake_does_not_put_off_confirming_a_damaged_identity() {
        use std::{
            sync::{
                Arc, Mutex,
                atomic::{AtomicBool, Ordering::SeqCst},
            },
            time::{Duration, Instant},
        };

        let damaged = Arc::new(AtomicBool::new(false));
        let asked = Arc::new(Mutex::new(None));
        let (account, active, dir, _) = crate::account::auth::tests::signed_in({
            let (damaged, asked) = (damaged.clone(), asked.clone());
            move |received| {
                (received.method == "POST" && received.path == "/_matrix/client/v3/keys/query")
                    .then(|| {
                        *asked.lock().unwrap() = Some(Instant::now());
                        let served: &[&str] = if damaged.load(SeqCst) { &ALL } else { &[] };
                        (200, answer_json(&identity(true), served, &[]))
                    })
            }
        })
        .await;
        // The login asks for the keys as well, in its own time: the check's
        // first answer with the damaged identity is the one after which no
        // identity is missing any more.
        let mut missing = active.identity_missing.subscribe_reset();
        let mut becomes_missing = async |wanted: bool| {
            tokio::time::timeout(IDENTITY_TEST_TIMEOUT, async {
                while missing.next().await.expect("the observer is open") != wanted {}
            })
            .await
            .expect("the check told whether an identity is served");
        };
        becomes_missing(true).await;
        let waking = tokio::spawn({
            let active = active.clone();
            async move {
                loop {
                    active.looked_at_keys();
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            }
        });
        damaged.store(true, SeqCst);
        becomes_missing(false).await;
        let first = asked.lock().unwrap().expect("the check asked");
        wait_for_damage(&active, true, "the identity was not said to be damaged").await;
        let took = first.elapsed();
        waking.abort();
        assert!(
            (super::CONFIRM_AFTER..super::ASK_AGAIN).contains(&took),
            "said after {took:?}"
        );
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Recovery is set up only from a device that is verified now: one that
    /// is not is refused before anything is written, whatever a page showed.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_unverified_device_does_not_set_up_recovery() {
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(|_| None).await;
        assert_ne!(active.own_device_verified().await, Some(true));
        let before = log.lock().unwrap().len();
        let error = active
            .enable_recovery(dirac_protocol::crypto::EnableRecoveryParams::default())
            .await
            .expect_err("an unverified device sets no recovery up");
        assert_eq!(error.code, ErrorCode::BadRequest);
        assert!(error.message.contains("not verified"), "{error:?}");
        // The sync beside it reads the backup's version and may write other
        // things (to-device messages, account data) at any moment: only a
        // write to what recovery sets up counts.
        let written: Vec<String> = log.lock().unwrap()[before..]
            .iter()
            .filter(|request| {
                ["PUT ", "POST ", "DELETE "]
                    .iter()
                    .any(|method| request.starts_with(method))
                    && [
                        "/room_keys/",
                        "m.secret_storage",
                        "m.megolm_backup",
                        "m.cross_signing",
                        "backup_disabled",
                        "/keys/device_signing/upload",
                    ]
                    .iter()
                    .any(|endpoint| request.contains(endpoint))
            })
            .cloned()
            .collect();
        assert!(written.is_empty(), "nothing was written: {written:?}");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Adds the signatures of `signed` to those `kept` has.
    fn add_signatures(kept: &mut serde_json::Value, signed: &serde_json::Value) {
        for (user, signatures) in signed["signatures"].as_object().into_iter().flatten() {
            for (id, signature) in signatures.as_object().into_iter().flatten() {
                kept["signatures"][user][id] = signature.clone();
            }
        }
    }

    /// Recovery another window or device set up is never set up over: the
    /// user was shown its key there. The page may not have heard of it yet,
    /// so the homeserver says.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn recovery_set_up_elsewhere_is_not_set_up_again() {
        use std::{
            sync::{Arc, Mutex},
            time::Duration,
        };

        use serde_json::json;

        const ME: &str = "@me:example.org";
        // The account's keys, as the homeserver has them.
        let keys = Arc::new(Mutex::new(json!({
            "device_keys": { ME: {} }, "failures": {},
        })));
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(move |received| {
            let mut keys = keys.lock().unwrap();
            let body = &received.body;
            let path = received.path.as_str();
            Some(match (received.method.as_str(), path) {
                ("POST", "/_matrix/client/v3/keys/upload") => {
                    if let Some(id) = body["device_keys"]["device_id"].as_str() {
                        keys["device_keys"][ME][id] = body["device_keys"].clone();
                    }
                    (
                        200,
                        json!({ "one_time_key_counts": { "signed_curve25519": 50 } }),
                    )
                }
                ("POST", "/_matrix/client/v3/keys/device_signing/upload") => {
                    for (name, sent) in [
                        ("master_keys", "master_key"),
                        ("self_signing_keys", "self_signing_key"),
                        ("user_signing_keys", "user_signing_key"),
                    ] {
                        keys[name][ME] = body[sent].clone();
                    }
                    (200, json!({}))
                }
                ("POST", "/_matrix/client/v3/keys/signatures/upload") => {
                    for (id, signed) in body[ME].as_object().into_iter().flatten() {
                        if signed["device_id"].is_string() {
                            add_signatures(&mut keys["device_keys"][ME][id], signed);
                        } else {
                            add_signatures(&mut keys["master_keys"][ME], signed);
                        }
                    }
                    (200, json!({ "failures": {} }))
                }
                ("POST", "/_matrix/client/v3/keys/query") => (200, keys.clone()),
                ("GET", _) if path.ends_with("/account_data/m.secret_storage.default_key") => {
                    (200, json!({ "key": "set-up-elsewhere" }))
                }
                ("GET", _)
                    if path.contains("/account_data/") || path.contains("/room_keys/version") =>
                {
                    (404, json!({ "errcode": "M_NOT_FOUND", "error": "none" }))
                }
                ("PUT", _) if path.contains("/account_data/") => (200, json!({})),
                ("POST", "/_matrix/client/v3/room_keys/version") => {
                    (200, json!({ "version": "1" }))
                }
                _ => return None,
            })
        })
        .await;
        tokio::time::timeout(IDENTITY_TEST_TIMEOUT, async {
            while active.own_device_verified().await != Some(true) {
                active.ask_own_keys().await;
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("the device is verified by the identity it set up");

        let error = active
            .enable_recovery(dirac_protocol::crypto::EnableRecoveryParams::default())
            .await
            .expect_err("a second key was made");
        assert_eq!(error.code, ErrorCode::Conflict, "{error:?}");
        let written: Vec<String> = log
            .lock()
            .unwrap()
            .iter()
            .filter(|request| request.starts_with("PUT ") && request.contains("m.secret_storage"))
            .cloned()
            .collect();
        assert!(written.is_empty(), "nothing was written: {written:?}");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The JSON of an answer with the keys of `body` under `names`, and the
    /// failures of `failed`.
    fn answer_json(body: &serde_json::Value, names: &[&str], failed: &[&str]) -> serde_json::Value {
        let mut out =
            serde_json::json!({ "device_keys": { "@me:example.org": {} }, "failures": {} });
        for name in names {
            out[name] = serde_json::json!({ "@me:example.org": body[name]["@me:example.org"] });
        }
        for server in failed {
            out["failures"][server] = serde_json::json!({ "status": 503 });
        }
        out
    }
}
