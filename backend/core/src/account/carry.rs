//! The room keys of a login that a "Log in again" replaced on this device
//! (`auth::install_takeover`), carried to the new device of the same user.
//!
//! Nothing is carried unless all of this holds, and is checked again before
//! each batch: the replaced login was signed in as this exact user, on this
//! homeserver, in this slot, less than `auth::RETIRED_KEYS_KEPT` ago; its
//! device trusted its own cross-signing identity (the anchor); and this
//! device is verified under that same identity, its master key the
//! anchor's. A verified device under an identity reset since, or set up
//! anew, gets nothing. The key backup is restored first; after it only the
//! keys this device does not have, or has from a later message on, are
//! imported. A key the replaced device got as history forwarded by another
//! member is left out: imported, it would lose who forwarded it, which the
//! timeline warns about.
//!
//! Keys are compared by their ratchet, not by their ID: a key this device
//! holds under the same ID that does not connect to the replaced device's
//! (one a homeserver could put into the backup) is a conflict, never a copy.
//!
//! The replaced login's keys are deleted (`auth::forget_retired_keys`) only
//! after one pass, from the first key to the last without a stop, found
//! every one of them on this device as good. Each start makes a new pass:
//! what a pass counted is never taken from an earlier one. Keys that stay
//! (left out, in conflict, not taken, unreadable) stay until they expire;
//! so do those of a replaced device that trusted no identity. No carry runs
//! where another backend may run the same account meanwhile.

use matrix_sdk::{
    Client,
    encryption::backups::BackupState,
    ruma::{RoomId, UserId},
};
use matrix_sdk_base::crypto::{
    UserIdentityData,
    olm::{ExportedRoomKey, InboundGroupSession},
    store::DynCryptoStore,
    vodozemac::megolm::SessionOrdering,
};
use serde::{Deserialize, Serialize};

use dirac_protocol::BackendError;

use crate::error::Result;

/// What the name a pass gives the replaced store's marks starts with; the
/// destination's sign-in and a random ID follow. No homeserver backup has
/// it. The stores do not keep it (see `Source for DynCryptoStore`): the name
/// only shows in what the store is asked.
pub(crate) const CARRIED: &str = "dirac-carried-to-";
/// The most keys read, compared and imported at once.
pub(crate) const BATCH: usize = 100;

/// What the latest pass of a carry of one replaced login's keys found,
/// recorded with it. A field it lacks reads as its default, so that a build
/// that adds one still reads the record an earlier build wrote: a record
/// that does not read loses its logins' list and their 30-day clock.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Journal {
    /// The sign-in the keys go to.
    pub sign_in: String,
    /// The passes made for that sign-in.
    pub passes: u64,
    /// Keys imported; keys this device had as good already; keys left out
    /// as forwarded history that this device does not have; keys this
    /// device holds under the same ID that do not connect; keys the import
    /// did not take; keys the store has that could not be read.
    pub imported: u64,
    pub covered: u64,
    pub forwarded: u64,
    pub conflicts: u64,
    pub refused: u64,
    pub unread: u64,
    /// The pass looked at every key it could read.
    pub done: bool,
}

impl Journal {
    /// Every key of the replaced store is on this device, as good.
    fn complete(&self) -> bool {
        self.done
            && self.forwarded == 0
            && self.conflicts == 0
            && self.refused == 0
            && self.unread == 0
    }
}

/// What a pass came to.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Carried {
    /// Every key is on this device, as good: the replaced login's keys may
    /// go.
    Complete,
    /// Every key that could be read was looked at, and some are not on this
    /// device: the replaced login's keys stay, until they expire.
    Incomplete,
    /// This device is not, or no longer, verified under the anchor.
    Untrusted,
}

/// The replaced login's crypto store, as a carry reads it.
#[cfg_attr(target_family = "wasm", matrix_sdk::async_trait(?Send))]
#[cfg_attr(not(target_family = "wasm"), matrix_sdk::async_trait)]
pub(crate) trait Source {
    /// Clears every mark of a pass.
    async fn restart(&self) -> Result<()>;
    /// Up to `limit` keys not marked read since the last `restart`.
    async fn unread(&self, pass: &str, limit: usize) -> Result<Vec<InboundGroupSession>>;
    async fn mark_read(&self, pass: &str, keys: &[(&RoomId, &str)]) -> Result<()>;
    /// How many keys the store has, and how many of them are marked read
    /// since the last `restart`.
    async fn counts(&self, pass: &str) -> Result<(usize, usize)>;
}

fn store_error(error: impl std::fmt::Display) -> BackendError {
    BackendError::internal(format!("reading the replaced device's keys: {error}"))
}

// The SDK's marks of what was backed up serve as the marks of a pass: they
// are the store's own, kept per key, and nothing else writes them in a
// replaced store. Both stores keep one flag per key and ignore the backup
// version they are given, so the pass's name does not tell its marks from
// an earlier pass's. What does is `restart`, which clears every flag before
// a pass begins, and the fence (`carries_on`) that lets only one carry run
// on a store at a time.
#[cfg_attr(target_family = "wasm", matrix_sdk::async_trait(?Send))]
#[cfg_attr(not(target_family = "wasm"), matrix_sdk::async_trait)]
impl Source for DynCryptoStore {
    async fn restart(&self) -> Result<()> {
        self.reset_backup_state().await.map_err(store_error)
    }

    async fn unread(&self, pass: &str, limit: usize) -> Result<Vec<InboundGroupSession>> {
        self.inbound_group_sessions_for_backup(pass, limit)
            .await
            .map_err(store_error)
    }

    async fn mark_read(&self, pass: &str, keys: &[(&RoomId, &str)]) -> Result<()> {
        self.mark_inbound_group_sessions_as_backed_up(pass, keys)
            .await
            .map_err(store_error)
    }

    async fn counts(&self, pass: &str) -> Result<(usize, usize)> {
        let counts = self
            .inbound_group_session_counts(Some(pass))
            .await
            .map_err(store_error)?;
        Ok((counts.total, counts.backed_up))
    }
}

/// What `NewDevice::verified_under` says for the device of `client`.
pub(super) async fn verified_under_of(client: &Client) -> Result<Option<String>> {
    let encryption = client.encryption();
    let Some(user_id) = client.user_id() else {
        return Ok(None);
    };
    let failed = |error: matrix_sdk::encryption::CryptoStoreError| {
        BackendError::internal(format!("reading this device's trust: {error}"))
    };
    let Some(identity) = encryption
        .get_user_identity(user_id)
        .await
        .map_err(failed)?
    else {
        return Ok(None);
    };
    let Some(device) = encryption.get_own_device().await.map_err(failed)? else {
        return Ok(None);
    };
    Ok(verified_master(
        identity.is_verified(),
        device.is_cross_signed_by_owner(),
        identity
            .master_key()
            .get_first_key()
            .map(|key| key.to_base64()),
    ))
}

/// The device the keys go to.
#[cfg_attr(target_family = "wasm", matrix_sdk::async_trait(?Send))]
#[cfg_attr(not(target_family = "wasm"), matrix_sdk::async_trait)]
pub(crate) trait Destination {
    /// The master key, in base64, of the identity this device is verified
    /// under: its own identity trusted here and this device signed by it.
    /// None for a device that is not.
    async fn verified_under(&self) -> Result<Option<String>>;
    /// Returns when what `verified_under` says may have changed, or after
    /// `at_most`.
    async fn wait_for_change(&self, at_most: std::time::Duration);
    /// Restores the key backup the homeserver has, if this device uses it:
    /// a key in it is not imported from the replaced device.
    async fn restore_backup(&self);
    /// How the key this device holds under `key`'s room and ID compares
    /// with `key`, by the ratchet: `Better` or `Equal` when it reads at
    /// least as far back. None when it holds none.
    async fn holds(&self, key: &InboundGroupSession) -> Result<Option<SessionOrdering>>;
    async fn import(&self, keys: Vec<ExportedRoomKey>) -> Result<()>;
}

/// The anchor of a replaced login's store: the master key, in base64, of the
/// identity of `user_id` its device trusted. None when it trusted none.
pub(crate) async fn anchor_of(source: &DynCryptoStore, user_id: &UserId) -> Result<Option<String>> {
    let Some(UserIdentityData::Own(own)) = source
        .get_user_identity(user_id)
        .await
        .map_err(store_error)?
    else {
        return Ok(None);
    };
    if !own.is_verified() {
        return Ok(None);
    }
    Ok(own.master_key().get_first_key().map(|key| key.to_base64()))
}

/// The master key a device is verified under: that of its own identity,
/// when the identity is trusted here and has signed the device.
fn verified_master(
    identity_trusted: bool,
    device_signed: bool,
    master: Option<String>,
) -> Option<String> {
    (identity_trusted && device_signed)
        .then_some(master)
        .flatten()
}

/// Makes one pass over the keys of `source`, a replaced login's store whose
/// anchor is `anchor`, for `destination`, the device of the sign-in
/// `sign_in`: restores the backup, then imports what the device misses.
/// Hands what it found to `save` before the keys it counted are marked
/// read, and starts the journal over: nothing it decides comes from an
/// earlier pass, so a pass cut short anywhere only means another.
pub(crate) async fn carry<S, D, F, Fut>(
    source: &S,
    destination: &D,
    anchor: &str,
    sign_in: &str,
    journal: &mut Journal,
    mut save: F,
) -> Result<Carried>
where
    S: Source + ?Sized,
    D: Destination + ?Sized,
    F: FnMut(Journal) -> Fut,
    Fut: std::future::Future<Output = Result<()>>,
{
    if destination.verified_under().await?.as_deref() != Some(anchor) {
        return Ok(Carried::Untrusted);
    }
    destination.restore_backup().await;
    // Every mark an earlier pass left, cut short or not, is cleared first:
    // that, not the pass's name, makes this pass look at every key.
    let pass = format!("{CARRIED}{sign_in}:{}", crate::util::random_id());
    source.restart().await?;
    let passes = if journal.sign_in == sign_in {
        journal.passes + 1
    } else {
        1
    };
    *journal = Journal {
        sign_in: sign_in.to_owned(),
        passes,
        ..Journal::default()
    };
    save(journal.clone()).await?;
    loop {
        if destination.verified_under().await?.as_deref() != Some(anchor) {
            return Ok(Carried::Untrusted);
        }
        let batch = source.unread(&pass, BATCH).await?;
        if batch.is_empty() {
            let (total, read) = source.counts(&pass).await?;
            journal.unread = u64::try_from(total.saturating_sub(read)).unwrap_or(u64::MAX);
            if journal.unread > 0 {
                tracing::warn!(
                    unread = journal.unread,
                    "some keys of the replaced device could not be read; they stay until they expire"
                );
            }
            journal.done = true;
            save(journal.clone()).await?;
            return Ok(if journal.complete() {
                Carried::Complete
            } else {
                Carried::Incomplete
            });
        }
        let mut wanted = Vec::new();
        for key in &batch {
            match destination.holds(key).await? {
                Some(SessionOrdering::Equal | SessionOrdering::Better) => journal.covered += 1,
                Some(SessionOrdering::Unconnected) => journal.conflicts += 1,
                _ if key.forwarder_data.is_some() => journal.forwarded += 1,
                _ => wanted.push(key),
            }
        }
        if !wanted.is_empty() {
            let mut keys = Vec::with_capacity(wanted.len());
            for key in &wanted {
                keys.push(key.export().await);
            }
            destination.import(keys).await?;
            // What the import took is what this device now has.
            for key in wanted {
                match destination.holds(key).await? {
                    Some(SessionOrdering::Equal | SessionOrdering::Better) => journal.imported += 1,
                    Some(SessionOrdering::Unconnected) => journal.conflicts += 1,
                    _ => journal.refused += 1,
                }
            }
        }
        // Recorded before the keys are marked read.
        save(journal.clone()).await?;
        let read: Vec<(&RoomId, &str)> = batch
            .iter()
            .map(|key| (key.room_id(), key.session_id()))
            .collect();
        source.mark_read(&pass, &read).await?;
    }
}

/// The device an account runs as, as a destination.
pub(crate) struct NewDevice<'a>(pub &'a super::Active);

impl NewDevice<'_> {
    fn client(&self) -> &Client {
        &self.0.client
    }
}

#[cfg_attr(target_family = "wasm", matrix_sdk::async_trait(?Send))]
#[cfg_attr(not(target_family = "wasm"), matrix_sdk::async_trait)]
impl Destination for NewDevice<'_> {
    async fn verified_under(&self) -> Result<Option<String>> {
        verified_under_of(self.client()).await
    }

    async fn wait_for_change(&self, at_most: std::time::Duration) {
        use futures_util::StreamExt as _;
        let mut changes = std::pin::pin!(self.client().encryption().verification_state());
        let _ = matrix_sdk::timeout::timeout(changes.next(), at_most).await;
    }

    async fn restore_backup(&self) {
        restore_first(self.0, BACKUP_PATIENCE).await;
    }

    async fn holds(&self, key: &InboundGroupSession) -> Result<Option<SessionOrdering>> {
        self.client()
            .encryption()
            .compare_room_key(key)
            .await
            .map_err(|error| BackendError::internal(format!("reading this device's keys: {error}")))
    }

    async fn import(&self, keys: Vec<ExportedRoomKey>) -> Result<()> {
        // The SDK imports keys from an export: one made here, in memory,
        // under a passphrase nobody else has, so a single round of the key
        // derivation is as safe as any.
        let passphrase = crate::util::random_id();
        let export = matrix_sdk_base::crypto::encrypt_room_key_export(&keys, &passphrase, 1)
            .map_err(|error| BackendError::internal(format!("handing over the keys: {error}")))?;
        self.client()
            .encryption()
            .import_room_keys_from_string(export, &passphrase)
            .await
            .map_err(|error| BackendError::internal(format!("importing the keys: {error}")))?;
        Ok(())
    }
}

/// How long a carry waits for this device to use the key backup the
/// homeserver has, before it compares keys without it.
const BACKUP_PATIENCE: std::time::Duration = std::time::Duration::from_secs(120);
/// How often a carry waiting for this device's verification looks again,
/// beside each change the SDK reports.
const TRUST_RECHECK: std::time::Duration = std::time::Duration::from_secs(60);

/// Carries, in the background of the account `active` in `slot`, the keys
/// of each replaced login of its user to this device, as the module says.
/// Ends with the account; the next start makes a new pass.
pub(crate) async fn carry_task(
    active: std::sync::Arc<super::Active>,
    host: std::sync::Arc<dyn crate::host::Host>,
    slot: String,
) {
    if !carries_on(host.as_ref()) {
        return;
    }
    if let Err(error) = carry_all(&active, host.as_ref(), &slot).await {
        tracing::warn!(%error, "could not carry the keys of a replaced device");
    }
}

/// Whether keys are carried under `host`: only where no other backend can
/// run the same account meanwhile, so that no two carries read one store
/// and each count half of it. Elsewhere the keys stay until they expire.
fn carries_on(host: &dyn crate::host::Host) -> bool {
    host.fences_store_writers()
}

async fn carry_all(active: &super::Active, host: &dyn crate::host::Host, slot: &str) -> Result<()> {
    let Some((homeserver, current)) =
        super::auth::stored_login(host, slot, &active.sign_in).await?
    else {
        return Ok(());
    };
    let logins = super::auth::retired_keys(
        host,
        slot,
        active.user_id.as_str(),
        &homeserver,
        current.as_deref(),
    )
    .await?;
    if logins.is_empty() {
        return Ok(());
    }
    active
        .client
        .encryption()
        .wait_for_e2ee_initialization_tasks()
        .await;
    let destination = NewDevice(active);
    let kept_for = u64::try_from(super::auth::RETIRED_KEYS_KEPT.as_millis()).unwrap_or(u64::MAX);
    for login in logins {
        let stores = login.stores.as_deref();
        let Some(source) = super::auth::open_retired_keys(host, slot, stores).await? else {
            continue;
        };
        let Some(anchor) = anchor_of(&*source, &active.user_id).await? else {
            // Its device trusted no identity of the user: nothing of it is
            // carried, and its keys stay only until they expire.
            tracing::info!("the replaced device was not verified; its keys are not carried");
            let _ = source.close().await;
            continue;
        };
        let until = login.retired_at.saturating_add(kept_for);
        let mut journal = login.carry.clone().unwrap_or_default();
        let carried = loop {
            if !wait_until_verified_under(&destination, &anchor, until).await {
                break None;
            }
            match carry(
                &*source,
                &destination,
                &anchor,
                &active.sign_in,
                &mut journal,
                |journal| super::auth::save_carry(host, slot, stores, journal),
            )
            .await?
            {
                Carried::Untrusted => {}
                carried => break Some(carried),
            }
        };
        let _ = source.close().await;
        drop(source);
        tracing::info!(
            ?carried,
            imported = journal.imported,
            covered = journal.covered,
            forwarded = journal.forwarded,
            conflicts = journal.conflicts,
            refused = journal.refused,
            unread = journal.unread,
            "carried the keys of a replaced device"
        );
        if carried == Some(Carried::Complete) {
            super::auth::forget_retired_keys(host, slot, stores).await?;
        }
    }
    Ok(())
}

/// Returns true once `destination` is verified under `anchor`; false when
/// that has not happened by `until` (milliseconds since the Unix epoch),
/// when the keys it would carry expire.
async fn wait_until_verified_under<D: Destination + ?Sized>(
    destination: &D,
    anchor: &str,
    until: u64,
) -> bool {
    loop {
        match destination.verified_under().await {
            Ok(Some(master)) if master == anchor => return true,
            Ok(_) => {}
            Err(error) => tracing::warn!(%error, "could not read whether this device is verified"),
        }
        let now = super::auth::now_ms();
        if now >= until {
            return false;
        }
        let left = std::time::Duration::from_millis(until - now);
        destination.wait_for_change(left.min(TRUST_RECHECK)).await;
    }
}

/// Waits, up to `patience`, for this device to use the key backup the
/// homeserver has, if it has one, then restores it: the keys in it are not
/// carried.
pub(crate) async fn restore_first(active: &super::Active, patience: std::time::Duration) {
    let backups = active.client.encryption().backups();
    if matches!(backups.fetch_exists_on_server().await, Ok(true)) {
        let mut states = std::pin::pin!(backups.state_stream());
        let enabled = async {
            use futures_util::StreamExt as _;
            while backups.state() != BackupState::Enabled {
                if states.next().await.is_none() {
                    break;
                }
            }
        };
        let _ = matrix_sdk::timeout::timeout(enabled, patience).await;
    }
    if let Ok(Some(current)) = backups.current_backup().await
        && (current.key_matches != Some(true) || !current.trusted)
    {
        tracing::info!(
            version = current.version,
            key_matches = ?current.key_matches,
            trusted = current.trusted,
            "the key backup is not restored before the keys are carried"
        );
    }
    for _ in 0..3 {
        match active
            .restore_new_backup(matrix_sdk::ruma::time::Instant::now())
            .await
        {
            super::backup::AutoRestore::Idle => return,
            super::backup::AutoRestore::Again => {}
            super::backup::AutoRestore::Failed => {
                matrix_sdk::sleep::sleep(std::time::Duration::from_secs(30)).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{
        collections::BTreeMap,
        sync::{
            Arc, Mutex,
            atomic::{AtomicUsize, Ordering},
        },
    };

    use matrix_sdk::ruma::{OwnedRoomId, room_id, user_id};
    use matrix_sdk_base::crypto::{
        OlmMachineBuilder,
        olm::{ForwarderData, KnownSenderData, SenderData},
        store::{
            IntoCryptoStore, MemoryStore,
            types::{Changes, IdentityChanges},
        },
        types::EventEncryptionAlgorithm,
        vodozemac::{
            Curve25519PublicKey, Curve25519SecretKey, Ed25519SecretKey,
            megolm::{ExportedSessionKey, GroupSession, SessionConfig},
        },
    };

    use super::*;

    /// A device that is verified under `anchor` (None: not verified) and
    /// holds the keys it was given.
    #[derive(Default)]
    struct Fake {
        anchor: Mutex<Option<String>>,
        keys: Mutex<BTreeMap<(OwnedRoomId, String), InboundGroupSession>>,
        /// What a restore of the backup brings.
        backup: Mutex<Vec<InboundGroupSession>>,
        restores: AtomicUsize,
        /// Imports after which the next one fails, as a stop part way would.
        fail_after: Mutex<Option<usize>>,
        imports: AtomicUsize,
        /// Sessions an import does not take.
        refuse: Mutex<Vec<String>>,
    }

    impl Fake {
        fn verified() -> Self {
            let fake = Self::default();
            *fake.anchor.lock().unwrap() = Some("anchor".to_owned());
            fake
        }

        fn hold(&self, key: &InboundGroupSession) {
            self.keys.lock().unwrap().insert(
                (key.room_id().to_owned(), key.session_id().to_owned()),
                key.clone(),
            );
        }

        fn held(&self, key: &InboundGroupSession) -> Option<u32> {
            self.keys
                .lock()
                .unwrap()
                .get(&(key.room_id().to_owned(), key.session_id().to_owned()))
                .map(InboundGroupSession::first_known_index)
        }
    }

    #[matrix_sdk::async_trait]
    impl Destination for Fake {
        async fn verified_under(&self) -> Result<Option<String>> {
            Ok(self.anchor.lock().unwrap().clone())
        }

        async fn wait_for_change(&self, at_most: std::time::Duration) {
            tokio::time::sleep(at_most.min(std::time::Duration::from_millis(20))).await;
        }

        async fn restore_backup(&self) {
            self.restores.fetch_add(1, Ordering::SeqCst);
            let restored = self.backup.lock().unwrap().clone();
            for key in &restored {
                self.hold(key);
            }
        }

        async fn holds(&self, key: &InboundGroupSession) -> Result<Option<SessionOrdering>> {
            let held = self
                .keys
                .lock()
                .unwrap()
                .get(&(key.room_id().to_owned(), key.session_id().to_owned()))
                .cloned();
            Ok(match held {
                Some(held) => Some(held.compare_ratchet(key).await),
                None => None,
            })
        }

        async fn import(&self, keys: Vec<ExportedRoomKey>) -> Result<()> {
            if let Some(after) = *self.fail_after.lock().unwrap()
                && self.imports.load(Ordering::SeqCst) >= after
            {
                return Err(BackendError::internal("stopped"));
            }
            self.imports.fetch_add(1, Ordering::SeqCst);
            let refuse = self.refuse.lock().unwrap().clone();
            for key in keys {
                if refuse.contains(&key.session_id) {
                    continue;
                }
                let session = InboundGroupSession::from_export(&key).unwrap();
                // As the SDK does: a key that reads less far back, or does
                // not connect, does not replace the one held.
                let held = self
                    .keys
                    .lock()
                    .unwrap()
                    .get(&(
                        session.room_id().to_owned(),
                        session.session_id().to_owned(),
                    ))
                    .cloned();
                let better = match held {
                    Some(held) => session.compare_ratchet(&held).await == SessionOrdering::Better,
                    None => true,
                };
                if better {
                    self.hold(&session);
                }
            }
            Ok(())
        }
    }

    /// A key of `room` whose first known index is `index`.
    fn session(room: &RoomId, index: u32) -> InboundGroupSession {
        let mut outbound = GroupSession::new(SessionConfig::version_1());
        for _ in 0..index {
            outbound.encrypt(b"earlier");
        }
        InboundGroupSession::new(
            Curve25519PublicKey::from(&Curve25519SecretKey::new()),
            Ed25519SecretKey::new().public_key(),
            room,
            &outbound.session_key(),
            SenderData::unknown(),
            None,
            EventEncryptionAlgorithm::MegolmV1AesSha2,
            None,
            false,
        )
        .unwrap()
    }

    /// `key` read from `index` on.
    async fn later(key: &InboundGroupSession, index: u32) -> InboundGroupSession {
        InboundGroupSession::from_export(&key.export_at_index(index).await).unwrap()
    }

    /// A key under `key`'s room and ID, at its index, whose ratchet does not
    /// connect to it: one anyone who can write to the backup could make.
    async fn forged(key: &InboundGroupSession) -> InboundGroupSession {
        let mut exported = key.export().await;
        let mut bytes = exported.session_key.to_bytes();
        bytes[10] ^= 0xff;
        exported.session_key = ExportedSessionKey::from_bytes(&bytes).unwrap();
        let forged = InboundGroupSession::from_export(&exported).unwrap();
        assert_eq!(forged.session_id(), key.session_id());
        assert_eq!(forged.first_known_index(), key.first_known_index());
        forged
    }

    fn forwarded(room: &RoomId) -> InboundGroupSession {
        let mut key = session(room, 0);
        key.forwarder_data = Some(ForwarderData::SenderUnverified(KnownSenderData {
            user_id: user_id!("@inviter:example.org").to_owned(),
            device_id: Some("INVITER".into()),
            master_key: Box::new(Ed25519SecretKey::new().public_key()),
        }));
        key
    }

    async fn store_with(sessions: Vec<InboundGroupSession>) -> Arc<DynCryptoStore> {
        let store = MemoryStore::new().into_crypto_store();
        store
            .save_changes(Changes {
                inbound_group_sessions: sessions,
                ..Default::default()
            })
            .await
            .unwrap();
        store
    }

    fn many(room: &RoomId, count: usize) -> Vec<InboundGroupSession> {
        (0..count).map(|_| session(room, 0)).collect()
    }

    async fn run<S: Source + ?Sized>(
        source: &S,
        destination: &Fake,
        journal: &Mutex<Journal>,
    ) -> Result<Carried> {
        let mut current = journal.lock().unwrap().clone();
        carry(
            source,
            destination,
            "anchor",
            "new",
            &mut current,
            |saved| {
                *journal.lock().unwrap() = saved;
                async { Ok(()) }
            },
        )
        .await
    }

    /// Imported, covered, forwarded, conflicts, refused.
    fn counted(journal: &Mutex<Journal>) -> (u64, u64, u64, u64, u64) {
        let journal = journal.lock().unwrap();
        (
            journal.imported,
            journal.covered,
            journal.forwarded,
            journal.conflicts,
            journal.refused,
        )
    }

    /// Only the keys this device misses, or has from a later message on,
    /// are imported; a key forwarded as history is left out, and keeps the
    /// replaced keys until this device has it as good.
    #[tokio::test]
    async fn only_missing_and_better_keys_are_carried() {
        let room = room_id!("!room:example.org");
        let missing = session(room, 0);
        let better = session(room, 0);
        let same = session(room, 2);
        let history = forwarded(room);
        let destination = Fake::verified();
        destination.hold(&later(&better, 5).await);
        destination.hold(&same);
        let source = store_with(vec![missing.clone(), better.clone(), same, history.clone()]).await;
        let journal = Mutex::new(Journal::default());
        assert_eq!(
            run(&*source, &destination, &journal).await.unwrap(),
            Carried::Incomplete
        );
        assert_eq!(destination.held(&missing), Some(0));
        assert_eq!(destination.held(&better), Some(0));
        assert_eq!(destination.held(&history), None);
        assert_eq!(counted(&journal), (2, 1, 1, 0, 0));
        assert!(journal.lock().unwrap().done);

        // A later pass finds the forwarded key once this device has it.
        destination.hold(&history);
        assert_eq!(
            run(&*source, &destination, &journal).await.unwrap(),
            Carried::Complete
        );
        assert_eq!(counted(&journal), (0, 4, 0, 0, 0));
        assert_eq!(journal.lock().unwrap().passes, 2);
    }

    /// A replaced login's keys in a data folder encrypted with a store key
    /// (`store_conversion`) open with that key and are carried.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn keys_of_a_replaced_login_in_an_encrypted_folder_are_carried() {
        use crate::{
            host::{Host as _, Stores, native::DirHost},
            store_key::StoreKey,
        };
        let dir =
            std::env::temp_dir().join(format!("dirac-keyed-carry-{}", crate::util::random_id()));
        let key = StoreKey::generate().unwrap();
        let host = DirHost::new(&dir, "Dirac test").with_store_key(Some(key.clone()));
        let name = Stores::name_for("replaced");
        let location = host.store_location("slot", Stores::Login(&name));
        let room = room_id!("!room:example.org");
        let kept = session(room, 0);
        {
            let database_key = key.sdk_stores();
            let store = matrix_sdk::SqliteCryptoStore::open_with_config(
                &matrix_sdk::SqliteStoreConfig::new(&location).database_key(Some(&database_key)),
            )
            .await
            .unwrap()
            .into_crypto_store();
            store
                .save_changes(Changes {
                    inbound_group_sessions: vec![kept.clone()],
                    ..Default::default()
                })
                .await
                .unwrap();
        }
        let file = std::path::Path::new(&location).join("matrix-sdk-crypto.sqlite3");
        let header = std::fs::read(&file).unwrap();
        assert!(
            !header.starts_with(b"SQLite format 3"),
            "the replaced keys are encrypted on disk"
        );
        let source = crate::account::auth::open_retired_keys(&host, "slot", Some(&name))
            .await
            .expect("the replaced keys open with the store key")
            .expect("they are there");
        let destination = Fake::verified();
        let journal = Mutex::new(Journal::default());
        assert_eq!(
            run(&*source, &destination, &journal).await.unwrap(),
            Carried::Complete
        );
        assert_eq!(destination.held(&kept), Some(0));
        drop(source);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A key this device holds under the same ID whose ratchet does not
    /// connect (put into the backup by whoever can write to it) is not a
    /// copy: it is a conflict, and the replaced keys stay.
    #[tokio::test]
    async fn a_key_under_the_same_id_that_does_not_connect_is_no_copy() {
        let room = room_id!("!room:example.org");
        let real = session(room, 0);
        let destination = Fake::verified();
        let forged = forged(&real).await;
        destination.backup.lock().unwrap().push(forged);
        let source = store_with(vec![real, session(room, 0)]).await;
        let journal = Mutex::new(Journal::default());
        assert_eq!(
            run(&*source, &destination, &journal).await.unwrap(),
            Carried::Incomplete
        );
        assert_eq!(counted(&journal), (1, 0, 0, 1, 0));
    }

    /// The backup is restored before the keys are compared: a key in it is
    /// this device's already, and not imported from the replaced one.
    #[tokio::test]
    async fn the_backup_is_restored_before_keys_are_compared() {
        let room = room_id!("!room:example.org");
        let backed_up = session(room, 0);
        let destination = Fake::verified();
        destination.backup.lock().unwrap().push(backed_up.clone());
        let source = store_with(vec![backed_up, session(room, 0)]).await;
        let journal = Mutex::new(Journal::default());
        assert_eq!(
            run(&*source, &destination, &journal).await.unwrap(),
            Carried::Complete
        );
        assert_eq!(destination.restores.load(Ordering::SeqCst), 1);
        assert_eq!(counted(&journal), (1, 1, 0, 0, 0));
    }

    /// Nothing goes to a device that is not verified under the identity the
    /// replaced one trusted: one not verified, or verified under another
    /// identity (a reset or a new setup), gets nothing, and stops the carry.
    #[tokio::test]
    async fn nothing_goes_to_a_device_not_verified_under_the_anchor() {
        let room = room_id!("!room:example.org");
        let source = store_with(many(room, 3)).await;
        for verified in [None, Some("another identity".to_owned())] {
            let destination = Fake::default();
            *destination.anchor.lock().unwrap() = verified.clone();
            let journal = Mutex::new(Journal::default());
            assert_eq!(
                run(&*source, &destination, &journal).await.unwrap(),
                Carried::Untrusted,
                "{verified:?}"
            );
            assert!(destination.keys.lock().unwrap().is_empty(), "{verified:?}");
            assert_eq!(destination.imports.load(Ordering::SeqCst), 0);
            assert_eq!(destination.restores.load(Ordering::SeqCst), 0);
        }

        // Trust lost part way stops before the next batch.
        let source = store_with(many(room, BATCH * 2)).await;
        let destination = Arc::new(Fake::verified());
        let mut current = Journal::default();
        let watched = destination.clone();
        let carried = carry(
            &*source,
            &*destination,
            "anchor",
            "new",
            &mut current,
            |saved| {
                if saved.imported > 0 {
                    *watched.anchor.lock().unwrap() = Some("reset identity".to_owned());
                }
                async { Ok(()) }
            },
        )
        .await
        .unwrap();
        assert_eq!(carried, Carried::Untrusted);
        assert_eq!(destination.keys.lock().unwrap().len(), BATCH);
    }

    /// A store whose keys cannot all be read.
    struct Unreadable {
        inner: Arc<DynCryptoStore>,
        hidden: usize,
    }

    #[matrix_sdk::async_trait]
    impl Source for Unreadable {
        async fn restart(&self) -> Result<()> {
            self.inner.restart().await
        }

        async fn unread(&self, pass: &str, limit: usize) -> Result<Vec<InboundGroupSession>> {
            let mut unread = self.inner.unread(pass, usize::MAX).await?;
            unread.truncate(unread.len().saturating_sub(self.hidden).min(limit));
            Ok(unread)
        }

        async fn mark_read(&self, pass: &str, keys: &[(&RoomId, &str)]) -> Result<()> {
            self.inner.mark_read(pass, keys).await
        }

        async fn counts(&self, pass: &str) -> Result<(usize, usize)> {
            self.inner.counts(pass).await
        }
    }

    /// A pass that ends while the store still has keys it did not give is
    /// not complete, and says how many.
    #[tokio::test]
    async fn keys_that_cannot_be_read_keep_the_carry_incomplete() {
        let room = room_id!("!room:example.org");
        let source = Unreadable {
            inner: store_with(many(room, 5)).await,
            hidden: 2,
        };
        let destination = Fake::verified();
        let journal = Mutex::new(Journal::default());
        assert_eq!(
            run(&source, &destination, &journal).await.unwrap(),
            Carried::Incomplete
        );
        assert_eq!(counted(&journal), (3, 0, 0, 0, 0));
        assert_eq!(journal.lock().unwrap().unread, 2);
    }

    /// A pass stopped at any point is never taken for a whole one: the next
    /// pass looks at every key again, and a forwarded key this device still
    /// lacks keeps the replaced keys, wherever the stop came.
    #[tokio::test]
    async fn a_pass_stopped_part_way_never_completes_the_carry() {
        let room = room_id!("!room:example.org");
        let mut keys = many(room, BATCH * 2);
        keys.push(forwarded(room));
        let source = store_with(keys).await;
        // Each save of a pass, the first and the last included, can be
        // where it stops: a kill, or a second "Log in again".
        for stop_at in 1..=5 {
            let destination = Fake::verified();
            let journal = Mutex::new(Journal::default());
            let saves = AtomicUsize::new(0);
            let mut current = Journal::default();
            let stopped = carry(
                &*source,
                &destination,
                "anchor",
                "new",
                &mut current,
                |saved| {
                    let stop = saves.fetch_add(1, Ordering::SeqCst) + 1 == stop_at;
                    if !stop {
                        *journal.lock().unwrap() = saved;
                    }
                    async move {
                        if stop {
                            Err(BackendError::internal("stopped"))
                        } else {
                            Ok(())
                        }
                    }
                },
            )
            .await;
            assert!(stopped.is_err(), "stopped at save {stop_at}");
            assert_eq!(
                run(&*source, &destination, &journal).await.unwrap(),
                Carried::Incomplete,
                "stopped at save {stop_at}"
            );
            assert_eq!(
                journal.lock().unwrap().forwarded,
                1,
                "stopped at save {stop_at}"
            );
        }

        // An import that fails stops the pass the same way.
        let destination = Fake::verified();
        *destination.fail_after.lock().unwrap() = Some(1);
        let journal = Mutex::new(Journal::default());
        run(&*source, &destination, &journal)
            .await
            .expect_err("stopped");
        *destination.fail_after.lock().unwrap() = None;
        assert_eq!(
            run(&*source, &destination, &journal).await.unwrap(),
            Carried::Incomplete
        );
        assert_eq!(destination.keys.lock().unwrap().len(), BATCH * 2);
        // The keys of the batch taken before the stop are counted again, as
        // this device's.
        let (imported, covered, forwarded, conflicts, refused) = counted(&journal);
        assert!(covered > 0);
        assert_eq!(
            (imported + covered, forwarded, conflicts, refused),
            (BATCH as u64 * 2, 1, 0, 0)
        );
    }

    /// A key the import did not take keeps the replaced keys: the carry is
    /// not complete.
    #[tokio::test]
    async fn a_key_not_taken_leaves_the_carry_incomplete() {
        let room = room_id!("!room:example.org");
        let sessions = many(room, 3);
        let refused = sessions[1].session_id().to_owned();
        let source = store_with(sessions).await;
        let destination = Fake::verified();
        destination.refuse.lock().unwrap().push(refused);
        let journal = Mutex::new(Journal::default());
        assert_eq!(
            run(&*source, &destination, &journal).await.unwrap(),
            Carried::Incomplete
        );
        assert_eq!(counted(&journal), (2, 0, 0, 0, 1));
    }

    /// A device is verified under its identity only when the identity is
    /// trusted here and has signed it.
    #[test]
    fn a_device_is_verified_under_a_trusted_identity_that_signed_it() {
        let master = || Some("master".to_owned());
        assert_eq!(verified_master(true, true, master()), master());
        assert_eq!(verified_master(false, true, master()), None);
        assert_eq!(verified_master(true, false, master()), None);
        assert_eq!(verified_master(true, true, None), None);
    }

    /// The wait for this device's verification gives up when the keys it
    /// would carry expire.
    #[tokio::test]
    async fn the_wait_for_verification_ends_when_the_keys_expire() {
        let destination = Fake::default();
        let until = crate::account::auth::now_ms() + 200;
        let waited = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            wait_until_verified_under(&destination, "anchor", until),
        )
        .await
        .expect("gave up when the keys expired");
        assert!(!waited);
        assert!(wait_until_verified_under(&Fake::verified(), "anchor", 0).await);
    }

    /// The anchor is the identity the replaced device trusted: none for a
    /// device that trusted no identity of its user, one it never or no
    /// longer verified, or another user.
    #[tokio::test]
    async fn the_anchor_is_the_identity_the_replaced_device_trusted() {
        let me = user_id!("@me:example.org");
        let store = Arc::new(MemoryStore::new());
        let machine = OlmMachineBuilder::new(me, "OLD".into())
            .with_crypto_store(store.clone())
            .build()
            .await
            .unwrap();
        let source = store.clone().into_crypto_store();
        assert_eq!(anchor_of(&*source, me).await.unwrap(), None, "no identity");
        machine.bootstrap_cross_signing(false).await.unwrap();
        let master = machine
            .get_identity(me, None)
            .await
            .unwrap()
            .expect("set up")
            .own()
            .expect("own")
            .master_key()
            .get_first_key()
            .unwrap()
            .to_base64();
        assert_eq!(anchor_of(&*source, me).await.unwrap(), Some(master));
        assert_eq!(
            anchor_of(&*source, user_id!("@other:example.org"))
                .await
                .unwrap(),
            None
        );

        // The same identity, known here but never or no longer verified.
        let Some(UserIdentityData::Own(own)) = source.get_user_identity(me).await.unwrap() else {
            panic!("own identity");
        };
        for state in ["NeverVerified", "VerificationViolation"] {
            let mut json = serde_json::to_value(&own).unwrap();
            json["verified"] = state.into();
            let unverified = serde_json::from_value(json).unwrap();
            source
                .save_changes(Changes {
                    identities: IdentityChanges {
                        changed: vec![UserIdentityData::Own(unverified)],
                        ..Default::default()
                    },
                    ..Default::default()
                })
                .await
                .unwrap();
            assert_eq!(anchor_of(&*source, me).await.unwrap(), None, "{state}");
        }
    }

    /// Keys are carried only under a host that fences other backends off
    /// the account's stores.
    #[test]
    fn keys_are_carried_only_where_no_other_backend_runs_the_account() {
        let dir = std::env::temp_dir().join(format!("dirac-carry-{}", crate::util::random_id()));
        let host = crate::host::flaky::FlakyHost::new(&dir);
        assert!(carries_on(&*host));
        host.shared.store(true, Ordering::SeqCst);
        assert!(!carries_on(&*host));
    }

    /// A device counts as verified under its identity only when both hold:
    /// the identity is trusted here, and the identity signed the device.
    /// One alone will not do, either way round.
    #[tokio::test]
    async fn a_device_is_verified_under_its_identity_only_when_trusted_and_signed_by_it() {
        use matrix_sdk::{ruma::device_id, test_utils::mocks::MatrixMockServer};

        let server = MatrixMockServer::new().await;
        server.mock_crypto_endpoints_preset().await;
        let me = user_id!("@me:example.org");
        let first = server
            .client_builder_for_crypto_end_to_end(me, device_id!("FIRST"))
            .build()
            .await;
        first
            .encryption()
            .bootstrap_cross_signing(None)
            .await
            .unwrap();
        let master = first
            .encryption()
            .get_user_identity(me)
            .await
            .unwrap()
            .expect("the identity")
            .master_key()
            .get_first_key()
            .expect("the master key")
            .to_base64();
        assert_eq!(verified_under_of(&first).await.unwrap(), Some(master));
        let trust = async |client: &Client| {
            let encryption = client.encryption();
            encryption.request_user_identity(me).await.unwrap();
            let identity = encryption.get_user_identity(me).await.unwrap().unwrap();
            let device = encryption.get_own_device().await.unwrap().unwrap();
            (identity.is_verified(), device.is_cross_signed_by_owner())
        };

        // The identity trusted here, as recovery leaves it, and the device
        // not signed by it.
        let trusting = server
            .set_up_new_device_for_encryption(&first, device_id!("TRUSTING"), vec![])
            .await;
        trusting
            .encryption()
            .request_user_identity(me)
            .await
            .unwrap();
        let keys = first
            .olm_machine_for_testing()
            .await
            .as_ref()
            .unwrap()
            .export_cross_signing_keys()
            .await
            .unwrap()
            .expect("the identity's private keys");
        trusting
            .olm_machine_for_testing()
            .await
            .as_ref()
            .unwrap()
            .import_cross_signing_keys(keys)
            .await
            .unwrap();
        assert_eq!(trust(&trusting).await, (true, false));
        assert_eq!(verified_under_of(&trusting).await.unwrap(), None);

        // The device signed by the identity, and the identity not trusted
        // here.
        let signed = server
            .set_up_new_device_for_encryption(&first, device_id!("SIGNED"), vec![])
            .await;
        first
            .encryption()
            .get_device(me, device_id!("SIGNED"))
            .await
            .unwrap()
            .expect("the new device, as the first one sees it")
            .verify()
            .await
            .unwrap();
        // Its scoped sync mock dropped without the budget (`fake::Scoped`).
        tokio::task::unconstrained(server.mock_sync().ok_and_run(&signed, |builder| {
            builder.add_change_device(me);
        }))
        .await;
        assert_eq!(trust(&signed).await, (false, true));
        assert_eq!(verified_under_of(&signed).await.unwrap(), None);
    }
}
