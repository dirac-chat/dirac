//! The devices the account is logged in on.

use std::{collections::HashMap, sync::Arc, time::Duration};

use dirac_protocol::BackendError;
use dirac_protocol::devices::{
    AccountManagement, AccountManagementParams, DeleteDevicesParams, Device, DeviceList,
    DeviceListStatus, RenameDeviceParams,
};
use futures_util::{
    StreamExt,
    stream::{self, select_all},
};
use matrix_sdk::{
    AuthApi,
    encryption::identities::UserIdentity,
    ruma::{
        DeviceId, OwnedDeviceId, UserId,
        api::client::{
            device::{self, delete_devices, get_devices},
            discovery::get_authorization_server_metadata::{self, v1::AuthorizationServerMetadata},
            keys::get_keys,
        },
    },
    sleep::sleep,
};
use matrix_sdk_base::crypto::{
    DeviceData,
    types::{DeviceKeys, SelfSigningPubkey},
};
use serde_json::Value;
use tokio::sync::broadcast::{self, error::RecvError};

use super::{Active, uia::Refusal};
use crate::{
    conn::{Asker, Emitter},
    error::{Context, Result},
    util::boxed,
};

impl Active {
    async fn listed_devices(&self) -> Result<Vec<device::Device>> {
        Ok(self
            .client
            .send(get_devices::v3::Request::new())
            .with_request_config(super::auth::at_once())
            .await
            .context("listing the devices")?
            .devices)
    }

    /// Check the homeserver's current list each time an action is submitted.
    /// A failed check also wakes the list so the UI can report it.
    pub(super) async fn require_listed_devices(&self, ids: &[OwnedDeviceId]) -> Result<()> {
        let result = self
            .listed_devices()
            .await
            .and_then(|listed| require_listed(ids.iter().map(|id| id.as_ref()), &listed));
        if result.is_err() {
            let _ = self.devices_changed.send(());
        }
        result
    }

    /// Asks the homeserver for the account's keys. A complete answer is kept
    /// as the latest word on them (`Active::served_own_keys`) unless one to
    /// a query sent later was kept already: answers that arrive out of order
    /// never move the evidence back. Returns the latest word after this
    /// answer, or `None` when the homeserver did not answer, or answered
    /// with a failure for our server.
    pub(super) async fn ask_own_keys(&self) -> Option<Arc<ServedKeys>> {
        let ticket = self
            .own_keys_tickets
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        let response = match self
            .client
            .send(self.own_keys_request())
            .with_request_config(super::auth::at_once())
            .await
        {
            Ok(response) => response,
            Err(error) => {
                tracing::debug!(%error, "could not ask for the account's keys");
                return None;
            }
        };
        if response
            .failures
            .contains_key(self.user_id.server_name().as_str())
        {
            return None;
        }
        let served = Arc::new(ServedKeys::of(&response, &self.user_id));
        let (latest, kept) = {
            let mut evidence = self.served_own_keys.lock().unwrap();
            let kept = ticket > evidence.ticket;
            if kept {
                evidence.ticket = ticket;
                evidence.answer = Some(served);
            }
            (evidence.answer.clone(), kept)
        };
        if kept {
            self.served_own_keys_answers.set(ticket);
        }
        latest
    }

    /// The rows, read under the latest answer about our keys; `read_under`
    /// is given its ticket as soon as it is kept, before anything waits,
    /// so that the list's own answer does not count as a newer one.
    async fn devices(&self, read_under: &std::sync::atomic::AtomicU64) -> Result<Vec<Device>> {
        let listed = self.listed_devices().await?;
        // What the homeserver serves now, asked on every read: a row is
        // verified only while that answer says so, read against the keys this
        // device holds, so that a device ID used again after a reset, or keys
        // the SDK has not taken in yet, never show a badge of the past.
        let served = self.ask_own_keys().await;
        read_under.store(
            self.served_own_keys.lock().unwrap().ticket,
            std::sync::atomic::Ordering::SeqCst,
        );
        // Read after the answer: what the SDK took in from it, or from an
        // earlier one, is compared with it. One read of the identity is the
        // anchor every row is checked against.
        let encryption = self.client.encryption();
        let keys = encryption.get_user_devices(&self.user_id).await;
        let identity = encryption.get_user_identity(&self.user_id).await;
        let anchor = identity
            .as_ref()
            .map(|identity| identity.as_ref().map(Anchor::of));
        let identity_missing = self.identity_missing.get();
        // This device vouches for others only while it is verified itself,
        // as the session says now: under the answer just kept, whose
        // contradiction of this device's keys withdraws every badge.
        let vouching = self.own_device_verified().await == Some(true);
        let current = self.client.device_id();
        Ok(listed
            .into_iter()
            .map(|device| {
                let stored = keys.as_ref().map(|keys| {
                    keys.get(&device.device_id)
                        .filter(|device| !device.is_deleted())
                        .map(|device| StoredDevice {
                            ed25519: device.ed25519_key().map(|key| key.to_base64()),
                            body: signed_body(device.as_device_keys()),
                        })
                });
                let served = served.as_ref().map(|served| Served {
                    master: served.master.as_deref(),
                    self_signing: served.self_signing.as_deref(),
                    row: served.devices.get(device.device_id.as_str()).map(|row| {
                        row.as_seen_under(anchor.as_ref().ok().and_then(Option::as_ref))
                    }),
                });
                let trust = row_trust(
                    served,
                    stored.as_ref().map_err(|_| ()),
                    anchor
                        .as_ref()
                        .map(|anchor| anchor.as_ref().map(|anchor| anchor.stored(vouching)))
                        .as_ref()
                        .map_err(|_| ()),
                    identity_missing,
                );
                Device {
                    current: current == Some(&*device.device_id),
                    device_id: device.device_id.to_string(),
                    display_name: device.display_name,
                    last_seen_ts: device.last_seen_ts.map(|ts| u64::from(ts.0)),
                    last_seen_ip: device.last_seen_ip,
                    has_keys: trust.has_keys,
                    verified: trust.verified,
                    verification_error: trust.error,
                    ed25519_key: trust.key,
                    keys_changed: trust.keys_changed,
                }
            })
            .collect())
    }

    pub(super) async fn devices_stream(&self, emitter: &Emitter) -> Result<()> {
        let encryption = self.client.encryption();
        let own = self.user_id.clone();
        // The ticket of the answer about our keys the list was last read
        // under, see `Active::ask_own_keys()`.
        let read_under = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let mut changes = select_all([
            boxed(
                futures_util::stream::iter(encryption.devices_stream().await.ok())
                    .flatten()
                    .filter_map(move |updates| {
                        let affects_own = updates.new.contains_key(&own)
                            || updates.changed.contains_key(&own)
                            || updates.deleted.contains_key(&own)
                            || (updates.new.is_empty()
                                && updates.changed.is_empty()
                                && updates.deleted.is_empty());
                        async move { affects_own.then_some(true) }
                    }),
            ),
            boxed(self.device_trust_changes().await.map(|_| true)),
            boxed(self.identity_missing.subscribe().map(|_| true)),
            boxed(changes(self.devices_changed.subscribe()).map(|_| false)),
            // An answer about our keys that another part of the account kept
            // after the one this list was read under (the account's own
            // asks, a recovery): the list is read again under it.
            boxed({
                let read_under = read_under.clone();
                self.served_own_keys_answers
                    .subscribe()
                    .filter_map(move |ticket| {
                        let newer = ticket > read_under.load(std::sync::atomic::Ordering::SeqCst);
                        async move { newer.then_some(false) }
                    })
            }),
        ]);

        // The last list of this sign-in, trust included, marked `Checking`
        // until it is read again: a new subscription never blanks what the
        // user was shown, and nothing acts on a row's trust before `Ready`.
        let mut snapshot = DeviceList {
            devices: self.device_descriptions.lock().unwrap().clone(),
            ..Default::default()
        };
        emitter.snap(&snapshot);
        let mut backoff = RETRY;
        let mut ingest = false;
        loop {
            let change = tokio::select! {
                biased;
                change = changes.next() => change,
                result = async {
                    // A retry asks the SDK to take the account's keys in first:
                    // what lags behind the homeserver settles that way, and
                    // only a conflict the SDK keeps stays unresolved.
                    if std::mem::take(&mut ingest) {
                        let _ = self.client.encryption().request_user_identity(&self.user_id).await;
                    }
                    self.devices(&read_under).await
                } => {
                    self.publish_devices(emitter, &mut snapshot, result);
                    // A failure, or a row whose keys are unresolved, is looked
                    // at again less and less often, up to every five minutes:
                    // one the SDK keeps in conflict does not resolve by
                    // itself.
                    let again = snapshot.status == DeviceListStatus::Error
                        || snapshot.devices.iter().any(|device| {
                            device.verification_error
                                || device.has_keys.is_none()
                                || (device.has_keys == Some(true) && device.verified.is_none())
                        });
                    let wait = again.then(|| {
                        let wait = backoff;
                        backoff = (backoff * 2).min(LONGEST_RETRY);
                        wait
                    });
                    if wait.is_none() {
                        backoff = RETRY;
                    }
                    tokio::select! {
                        change = changes.next() => change,
                        () = sleep(wait.unwrap_or_default()), if wait.is_some() => {
                            ingest = true;
                            Some(false)
                        }
                    }
                }
            };
            match change {
                None => return Ok(()),
                // A change that may move trust holds what acts on it until
                // the list is read again; the rows keep their last trust.
                Some(true) if snapshot.status != DeviceListStatus::Checking => {
                    snapshot.status = DeviceListStatus::Checking;
                    emitter.snap(&snapshot);
                }
                Some(_) => {}
            }
        }
    }

    fn publish_devices(
        &self,
        emitter: &Emitter,
        snapshot: &mut DeviceList,
        result: Result<Vec<Device>>,
    ) {
        let next = match result {
            Ok(updated) => {
                self.device_descriptions
                    .lock()
                    .unwrap()
                    .clone_from(&updated);
                DeviceList {
                    devices: updated,
                    status: DeviceListStatus::Ready,
                }
            }
            // The failure shows beside the last rows, which stay as they
            // were; nothing acts on them until a read succeeds.
            Err(error) => {
                tracing::debug!(%error.message, "could not list the devices");
                DeviceList {
                    devices: snapshot.devices.clone(),
                    status: DeviceListStatus::Error,
                }
            }
        };
        if next != *snapshot {
            emitter.snap(&next);
            *snapshot = next;
        }
    }

    /// The pages of the account's identity provider for its devices and for
    /// removing each one asked for that the homeserver lists now, from the
    /// homeserver's metadata, read anew. None when the homeserver has none or none that validates, and
    /// `unreachable` when it could not be asked.
    pub(super) async fn account_management(
        &self,
        params: AccountManagementParams,
    ) -> AccountManagement {
        let request = get_authorization_server_metadata::v1::Request::new();
        // The page waits on this: a homeserver that cannot answer now is said
        // so at once, rather than asked again and again.
        let answer = self
            .client
            .send(request)
            .with_request_config(super::auth::at_once())
            .await;
        let provider = match answer {
            Ok(response) => {
                let provider = serde_json::from_str::<Value>(response.metadata.json().get())
                    .ok()
                    .and_then(|metadata| provider(&metadata));
                *self.known_provider.lock().unwrap() = Some(provider.clone());
                provider
            }
            Err(error) if error.is_endpoint_not_implemented() => {
                *self.known_provider.lock().unwrap() = Some(None);
                None
            }
            Err(error) => {
                tracing::debug!(%error, "could not ask for the account management metadata");
                let known = self.known_provider.lock().unwrap().clone();
                match known {
                    // What the homeserver answered last in this session: a
                    // provider it named keeps its pages through a failure,
                    // and an answer that named none keeps devices signed out
                    // here.
                    Some(known) => known,
                    // Signed in with the homeserver's own login, which a
                    // homeserver that delegates its accounts does not offer:
                    // devices are signed out here, as on a homeserver that
                    // names no provider.
                    None if matches!(self.client.auth_api(), Some(AuthApi::Matrix(_))) => None,
                    None => {
                        return AccountManagement {
                            unreachable: true,
                            ..Default::default()
                        };
                    }
                }
            }
        };
        let Some(provider) = provider else {
            return AccountManagement::default();
        };
        // Only for devices the homeserver lists now, as for every other
        // action on a device: the page asks again when Sign Out is clicked,
        // and opens nothing for a device that left meanwhile.
        let listed = if params.device_ids.is_empty() {
            Vec::new()
        } else {
            match self.listed_devices().await {
                Ok(listed) => listed,
                Err(error) => {
                    tracing::debug!(%error.message, "could not list the devices");
                    let _ = self.devices_changed.send(());
                    return AccountManagement {
                        unreachable: true,
                        ..Default::default()
                    };
                }
            }
        };
        let (remove, gone): (Vec<_>, Vec<_>) = params.device_ids.into_iter().partition(|id| {
            listed
                .iter()
                .any(|device| device.device_id.as_str() == id.as_str())
        });
        if !gone.is_empty() {
            let _ = self.devices_changed.send(());
        }
        let remove = remove
            .into_iter()
            .map(|device_id| {
                let url = provider.url(Some(&device_id)).into();
                (device_id, url)
            })
            .collect();
        AccountManagement {
            devices: Some(provider.url(None).into()),
            remove,
            unreachable: false,
        }
    }

    pub(super) async fn rename_device(&self, params: RenameDeviceParams) -> Result<()> {
        let device_id = OwnedDeviceId::from(params.device_id);
        self.require_listed_devices(std::slice::from_ref(&device_id))
            .await?;
        self.client
            .rename_device(&device_id, params.display_name.trim())
            .await
            .context("renaming the device")?;
        let _ = self.devices_changed.send(());
        Ok(())
    }

    /// Signs devices out. The homeserver usually wants to know who is
    /// asking first; the user answers through the UI.
    pub(super) async fn delete_devices(
        &self,
        params: DeleteDevicesParams,
        asker: &Asker,
    ) -> Result<()> {
        let device_ids: Vec<OwnedDeviceId> = params
            .device_ids
            .into_iter()
            .map(OwnedDeviceId::from)
            .collect();
        if device_ids.is_empty() {
            return Ok(());
        }

        let outcome = self
            .uia(asker)
            .run(|auth| {
                let device_ids = &device_ids;
                async move {
                    self.require_listed_devices(device_ids)
                        .await
                        .map_err(Refusal::Failed)?;
                    let mut request = delete_devices::v3::Request::new(device_ids.clone());
                    request.auth = auth;
                    // The dialog waits on this: a limit the homeserver sets
                    // is the user's to see at once.
                    self.client
                        .send(request)
                        .with_request_config(super::auth::at_once())
                        .await
                        .map(|_| ())
                        .map_err(Refusal::from_http)
                }
            })
            .await
            .map_err(|mut error| {
                error.message = format!("signing the devices out: {}", error.message);
                error
            });
        let _ = self.devices_changed.send(());
        outcome
    }
}

fn require_listed<'a>(
    ids: impl IntoIterator<Item = &'a DeviceId>,
    listed: &[device::Device],
) -> Result<()> {
    for id in ids {
        if !listed
            .iter()
            .any(|device| device.device_id.as_str() == id.as_str())
        {
            return Err(BackendError::not_found("device not found"));
        }
    }
    Ok(())
}

/// How soon a failed or unresolved read of the list or its keys is tried
/// again, at first.
const RETRY: Duration = Duration::from_secs(5);
/// The longest wait between such tries.
const LONGEST_RETRY: Duration = Duration::from_secs(300);

/// What the homeserver served of the account's keys in one completed key
/// query: each device, and the identity's master and self-signing keys,
/// unpadded base64.
#[derive(Debug, Default)]
pub(crate) struct ServedKeys {
    devices: HashMap<String, ServedDevice>,
    master: Option<String>,
    self_signing: Option<String>,
}

/// The latest complete answer about the account's own keys, and the number
/// of the query it answered, see `Active::ask_own_keys()`.
#[derive(Debug, Default)]
pub(crate) struct OwnKeysEvidence {
    pub(super) ticket: u64,
    pub(super) answer: Option<Arc<ServedKeys>>,
}

/// One device as served.
#[derive(Debug, Default)]
struct ServedDevice {
    /// Its Ed25519 key, as served.
    ed25519: Option<String>,
    /// Its keys, when they carry its own valid signature and the user and
    /// device ID they are served under.
    keys: Option<DeviceKeys>,
}

/// What a device's own signature covers: its keys without the signatures
/// and what servers add unsigned. Two records with the same Ed25519 key can
/// differ in it, in their Curve25519 key for one.
fn signed_body(keys: &DeviceKeys) -> Option<Value> {
    let mut body = serde_json::to_value(keys).ok()?;
    let fields = body.as_object_mut()?;
    fields.remove("signatures");
    fields.remove("unsigned");
    Some(body)
}

/// Whether the cross-signing key `key`, as served, belongs to `user_id`, is
/// for `usage`, and, for a subkey, carries a valid signature of the master
/// key `master`, unpadded base64.
fn served_key_is(key: &Value, user_id: &UserId, usage: &str, master: Option<&str>) -> bool {
    use matrix_sdk_base::crypto::vodozemac::{Ed25519PublicKey, Ed25519Signature};
    let typed = key["user_id"] == user_id.as_str()
        && key["usage"]
            .as_array()
            .is_some_and(|usages| usages.iter().any(|u| u == usage));
    let Some(master) = master else {
        return typed;
    };
    let Some(signature) = key["signatures"][user_id.as_str()][format!("ed25519:{master}")].as_str()
    else {
        return false;
    };
    let mut body = key.clone();
    if let Some(fields) = body.as_object_mut() {
        fields.remove("signatures");
        fields.remove("unsigned");
    }
    let (Ok(canonical), Ok(master), Ok(signature)) = (
        matrix_sdk::ruma::CanonicalJsonValue::try_from(body),
        Ed25519PublicKey::from_base64(master),
        Ed25519Signature::from_base64(signature),
    ) else {
        return false;
    };
    typed
        && master
            .verify(canonical.to_string().as_bytes(), &signature)
            .is_ok()
}

impl ServedDevice {
    /// The device as a row reads it: whether its served record, the very one
    /// whose key the row compares, is signed by the self-signing key of the
    /// identity this device holds (`anchor`).
    fn as_seen_under(&self, anchor: Option<&Anchor>) -> ServedRow {
        ServedRow {
            ed25519: self.ed25519.clone(),
            body: self.keys.as_ref().and_then(signed_body),
            valid: self.keys.is_some(),
            signed: self
                .keys
                .as_ref()
                .zip(anchor)
                .is_some_and(|(keys, anchor)| {
                    anchor.self_signing_key.verify_device_keys(keys).is_ok()
                }),
        }
    }
}

impl ServedKeys {
    /// Whether this answer serves the device `device_id` with its own valid
    /// signature and the very record `stored`, every signed key and field.
    pub(super) fn serves_record(&self, device_id: &str, stored: &DeviceKeys) -> bool {
        self.devices
            .get(device_id)
            .and_then(|device| device.keys.as_ref())
            .and_then(signed_body)
            .is_some_and(|served| Some(served) == signed_body(stored))
    }

    /// The Ed25519 key this answer serves the device `device_id` under,
    /// with its own valid signature, when it is another than the one of the
    /// record `stored`: the device's keys changed, see `Device::keys_changed`.
    pub(super) fn changed_key(
        &self,
        device_id: &str,
        stored: &DeviceKeys,
    ) -> Option<matrix_sdk_base::crypto::vodozemac::Ed25519PublicKey> {
        let served = self.devices.get(device_id)?.keys.as_ref()?.ed25519_key()?;
        (Some(served) != stored.ed25519_key()).then_some(served)
    }

    fn of(response: &get_keys::v3::Response, user_id: &UserId) -> Self {
        fn json<T>(raw: &matrix_sdk::ruma::serde::Raw<T>) -> Value {
            serde_json::from_str(raw.json().get()).unwrap_or_default()
        }
        /// The one key of a cross-signing key.
        fn only_key(key: &Value) -> Option<String> {
            let keys = key["keys"].as_object()?;
            match keys.values().collect::<Vec<_>>()[..] {
                [key] => key.as_str().map(ToOwned::to_owned),
                _ => None,
            }
        }
        let master = response
            .master_keys
            .get(user_id)
            .map(json)
            .filter(|key| served_key_is(key, user_id, "master", None))
            .and_then(|key| only_key(&key));
        Self {
            devices: response
                .device_keys
                .get(user_id)
                .into_iter()
                .flatten()
                .map(|(device_id, raw)| {
                    let ed25519 = json(raw)["keys"][format!("ed25519:{device_id}")]
                        .as_str()
                        .map(ToOwned::to_owned);
                    let keys = raw.deserialize_as::<DeviceKeys>().ok().filter(|keys| {
                        keys.user_id == *user_id
                            && keys.device_id == *device_id
                            && DeviceData::try_from(keys).is_ok()
                    });
                    (device_id.to_string(), ServedDevice { ed25519, keys })
                })
                .collect(),
            // A served self-signing key counts only as the subkey of the
            // served master key: an identity served without that link, or
            // with keys of another user or use, is not the stored one.
            master: master.clone(),
            self_signing: response
                .self_signing_keys
                .get(user_id)
                .map(json)
                .filter(|key| served_key_is(key, user_id, "self_signing", master.as_deref()))
                .and_then(|key| only_key(&key)),
        }
    }
}

/// The account's identity, as one read of the crypto store has it: what
/// every row of a read is checked against.
struct Anchor {
    master: Option<String>,
    self_signing: Option<String>,
    self_signing_key: SelfSigningPubkey,
    /// This device holds the identity as verified: signed by a key of it,
    /// or verified by the user here, see `Active::own_device_verification()`.
    trusted: bool,
}

impl Anchor {
    fn of(identity: &UserIdentity) -> Self {
        Self {
            master: identity
                .master_key()
                .get_first_key()
                .map(|key| key.to_base64()),
            self_signing: identity
                .self_signing_key()
                .get_first_key()
                .map(|key| key.to_base64()),
            self_signing_key: identity.self_signing_key().clone(),
            trusted: identity.is_verified(),
        }
    }

    /// The identity as a row reads it; `vouching`: this device is verified
    /// now, see `Active::own_device_verified()`.
    fn stored(&self, vouching: bool) -> StoredIdentity {
        StoredIdentity {
            master: self.master.clone(),
            self_signing: self.self_signing.clone(),
            trusted: self.trusted && vouching,
        }
    }
}

/// A device as the SDK stores it.
#[derive(Debug)]
struct StoredDevice {
    ed25519: Option<String>,
    /// See [`signed_body`].
    body: Option<Value>,
}

/// The account's identity as the SDK stores it.
#[derive(Debug)]
struct StoredIdentity {
    master: Option<String>,
    self_signing: Option<String>,
    /// This device holds the identity as verified, and is verified by it
    /// now: only then does it vouch for, or against, another device.
    trusted: bool,
}

/// One served device, as checked against the stored identity.
#[derive(Debug, Clone)]
struct ServedRow {
    ed25519: Option<String>,
    /// See [`signed_body`].
    body: Option<Value>,
    /// The record carries its own valid signature, under its user and ID.
    valid: bool,
    /// The record is signed by the stored identity's self-signing key.
    signed: bool,
}

/// One completed answer, as a row reads it.
#[derive(Debug)]
struct Served<'a> {
    master: Option<&'a str>,
    self_signing: Option<&'a str>,
    /// The device, if the answer served it.
    row: Option<ServedRow>,
}

/// A row's keys and trust, whether reading them failed, and the Ed25519 key
/// its trust is about once it is resolved.
#[derive(Debug, PartialEq, Eq)]
struct RowTrust {
    has_keys: Option<bool>,
    verified: Option<bool>,
    error: bool,
    key: Option<String>,
    /// The homeserver serves the device with another Ed25519 key than the
    /// one this device holds for it, see `Device::keys_changed`.
    keys_changed: bool,
}

/// A row's trust from what the homeserver serves now (`None`: the query
/// failed) and what the SDK stores (`Err`: the store could not be read).
///
/// Verified only when the record served for the device carries its own
/// signature and is signed by the self-signing key of the identity this
/// device holds as verified, that identity being the one served, and the
/// record being the one the SDK holds for it: every key and field the
/// device's signature covers, not its Ed25519 key alone. A device the SDK has
/// not taken in, or keeps other keys of than those served (it refuses a
/// changed Ed25519 key under the same ID), or an identity the SDK has not
/// taken in, is unresolved, never verified. Under an identity this device
/// does not hold as verified, no device is verified or unverified here.
fn row_trust(
    served: Option<Served<'_>>,
    stored: std::result::Result<&Option<StoredDevice>, ()>,
    identity: std::result::Result<&Option<StoredIdentity>, ()>,
    identity_missing: bool,
) -> RowTrust {
    let unresolved = |has_keys| RowTrust {
        has_keys,
        verified: None,
        error: false,
        key: None,
        keys_changed: false,
    };
    let Some(served) = served else {
        let has_keys = matches!(stored, Ok(Some(_))).then_some(true);
        return RowTrust {
            has_keys,
            verified: None,
            error: true,
            key: None,
            keys_changed: false,
        };
    };
    let (Ok(stored), Ok(identity)) = (stored, identity) else {
        return RowTrust {
            has_keys: Some(served.row.is_some()),
            verified: None,
            error: true,
            key: None,
            keys_changed: false,
        };
    };
    let (row, stored) = match (&served.row, stored) {
        // Served without keys and stored without them: it takes no part
        // in encryption.
        (None, None) => {
            return RowTrust {
                has_keys: Some(false),
                verified: Some(false),
                error: false,
                key: None,
                keys_changed: false,
            };
        }
        // The SDK still holds keys the homeserver no longer serves.
        (None, Some(_)) => return unresolved(None),
        // Keys the SDK has not taken in yet.
        (Some(_), None) => return unresolved(Some(true)),
        (Some(row), Some(stored)) => (row, stored),
    };
    // Served with another Ed25519 key, under its own valid signature: the
    // device was signed out and signed in again under the same ID, and the
    // SDK, which refuses a changed key under a known ID, keeps the old one
    // for good. Nobody verified the keys served now on this device.
    let keys_changed = row.valid
        && row.ed25519.is_some()
        && stored.ed25519.is_some()
        && row.ed25519 != stored.ed25519;
    if !keys_changed
        && (!row.valid
            || row.ed25519.is_none()
            || row.ed25519 != stored.ed25519
            || row.body.is_none()
            || row.body != stored.body)
    {
        return unresolved(Some(true));
    }
    let verified = if identity_missing {
        // A server-confirmed missing identity: nothing vouches for a device.
        (!row.signed).then_some(false)
    } else {
        match identity {
            Some(identity)
                if identity.master.is_some()
                    && identity.master.as_deref() == served.master
                    && identity.self_signing.as_deref() == served.self_signing =>
            {
                // This device vouches for a device only through an
                // identity it holds as verified; through another, what a
                // device is stays unknown here.
                identity.trusted.then_some(row.signed)
            }
            // The homeserver serves no identity, and the SDK holds none.
            None if served.master.is_none() => Some(false),
            // An identity the SDK has not taken in, or kept over the one
            // served.
            _ => None,
        }
    };
    if keys_changed {
        // Where this device vouches at all, the keys served now are
        // unverified, whoever signed them: the user verifies them again, or
        // signs the device out.
        return RowTrust {
            has_keys: Some(true),
            verified: verified.map(|_| false),
            error: false,
            key: row.ed25519.clone(),
            keys_changed: true,
        };
    }
    RowTrust {
        has_keys: Some(true),
        key: verified.is_some().then(|| row.ed25519.clone()).flatten(),
        keys_changed: false,
        verified,
        error: false,
    }
}

/// Whether the latest answer about the account's keys contradicts what this
/// device holds of itself: the answer leaves this device out, serves other
/// keys of it, serves another identity than the stored one (or none), or
/// serves this device's record without the signature the stored identity
/// has on it. A contradiction withdraws this device's verification at once,
/// until an answer and the store agree again.
pub(super) fn contradicts_own_keys(
    served: &ServedKeys,
    device_id: &str,
    stored: &DeviceKeys,
    identity: Option<&UserIdentity>,
    signed_in_store: bool,
) -> bool {
    let Some(device) = served.devices.get(device_id) else {
        return true;
    };
    let Some(keys) = &device.keys else {
        return true;
    };
    if signed_body(keys).is_none() || signed_body(keys) != signed_body(stored) {
        return true;
    }
    let Some(identity) = identity else {
        return false;
    };
    let anchor = Anchor::of(identity);
    anchor.master != served.master
        || anchor.self_signing != served.self_signing
        || (signed_in_store && !device.as_seen_under(Some(&anchor)).signed)
}

/// Asks the homeserver for the account's keys when the account starts and
/// whenever the SDK takes in a change to them, so that an answer that
/// contradicts this device's own keys withdraws its verification (see
/// `Active::own_device_verification()`); while the latest answer does, it
/// asks again, less and less often.
pub(super) async fn own_keys_task(active: Arc<Active>) {
    let encryption = active.client.encryption();
    encryption.wait_for_e2ee_initialization_tasks().await;
    let own = active.user_id.clone();
    let identities_own = own.clone();
    let mut changes = select_all([
        boxed(
            stream::iter(encryption.devices_stream().await.ok())
                .flatten()
                .filter_map(move |updates| {
                    let ours = updates.new.contains_key(&own)
                        || updates.changed.contains_key(&own)
                        || updates.deleted.contains_key(&own)
                        // An update with nothing in it: some were missed.
                        || (updates.new.is_empty()
                            && updates.changed.is_empty()
                            && updates.deleted.is_empty());
                    async move { ours.then_some(()) }
                }),
        ),
        boxed(
            stream::iter(encryption.user_identities_stream().await.ok())
                .flatten()
                .filter_map(move |updates| {
                    let ours = updates.new.contains_key(&identities_own)
                        || updates.changed.contains_key(&identities_own);
                    async move { ours.then_some(()) }
                }),
        ),
        // Every answer of the SDK's own queries about our keys, also one
        // that changed nothing in the store (that left out this device, or
        // served keys the SDK refused). The first item is the count now.
        boxed(
            stream::iter(encryption.own_keys_answers().await.ok())
                .flatten()
                .skip(1)
                .map(|_| ()),
        ),
    ]);
    // What any caller keeps as the latest word: one that contradicts this
    // device's keys keeps the retry going.
    let mut kept = active.served_own_keys_answers.subscribe();
    let mut backoff = RETRY;
    loop {
        active.ask_own_keys().await;
        // Not settled while there is no answer, the latest one contradicts
        // this device's keys, or the store cannot be read: asked again, less
        // and less often, through failed asks too, until it is.
        let mut unsettled = !active.own_keys_settled().await;
        loop {
            let again = async {
                if unsettled {
                    sleep(backoff).await;
                } else {
                    std::future::pending::<()>().await;
                }
            };
            tokio::select! {
                change = changes.next() => {
                    if change.is_none() {
                        return;
                    }
                    backoff = RETRY;
                    break;
                }
                () = again => {
                    backoff = (backoff * 2).min(LONGEST_RETRY);
                    break;
                }
                answer = kept.next() => {
                    if answer.is_none() {
                        return;
                    }
                    unsettled = !active.own_keys_settled().await;
                }
            }
        }
    }
}

/// The account management of the identity provider the homeserver names:
/// the address of its pages and the actions it says they take.
#[derive(Clone, Debug)]
pub(crate) struct Provider {
    base: url::Url,
    actions: Vec<String>,
}

/// The provider of valid metadata. Valid is what v1.9.3 took (the fields a
/// client needs for the authorization code grant: the endpoints, the
/// registration endpoint, the `query` and `fragment` response modes, the
/// `code` response type, both grant types, S256), with every address `https`
/// as the SDK requires; the account management address, or else the issuer,
/// must be an `https` page of the issuer's origin, without credentials.
fn provider(metadata: &Value) -> Option<Provider> {
    let fields = metadata.as_object()?;
    let present = |name: &str| fields.get(name).is_some_and(Value::is_string);
    let absent_or_string = |name: &str| fields.get(name).is_none_or(Value::is_string);
    let strings = |name: &str| -> Option<Vec<String>> {
        match fields.get(name) {
            None => Some(Vec::new()),
            Some(value) => value
                .as_array()?
                .iter()
                .map(|item| item.as_str().map(str::to_owned))
                .collect(),
        }
    };
    let lists = |name: &str, item: &str| {
        fields
            .get(name)
            .and_then(Value::as_array)
            .is_some_and(|items| items.iter().any(|value| value == item))
    };
    let complete = [
        "issuer",
        "authorization_endpoint",
        "token_endpoint",
        "revocation_endpoint",
        "registration_endpoint",
    ]
    .into_iter()
    .all(present)
        && absent_or_string("account_management_uri")
        && absent_or_string("device_authorization_endpoint")
        && strings("prompt_values_supported").is_some()
        && lists("response_modes_supported", "query")
        && lists("response_modes_supported", "fragment")
        && lists("response_types_supported", "code")
        && lists("grant_types_supported", "authorization_code")
        && lists("grant_types_supported", "refresh_token")
        && lists("code_challenge_methods_supported", "S256");
    let actions = strings("account_management_actions_supported")?;
    if !complete {
        tracing::debug!("the account management metadata is incomplete");
        return None;
    }
    let parsed: AuthorizationServerMetadata = serde_json::from_value(metadata.clone()).ok()?;
    if parsed.validate_urls().is_err() {
        tracing::debug!("the account management metadata has addresses that are not https");
        return None;
    }
    let issuer = parsed.issuer;
    let base = parsed
        .account_management_uri
        .unwrap_or_else(|| issuer.clone());
    if base.scheme() != "https"
        || base.origin() != issuer.origin()
        || !base.username().is_empty()
        || base.password().is_some()
    {
        tracing::warn!("the account management address is not an https page of the issuer");
        return None;
    }
    Some(Provider { base, actions })
}

impl Provider {
    /// The page that lists the account's devices, or that removes `device`,
    /// with the action in the name the provider gives it: the stable name,
    /// unless the provider lists only one of the older names. Any `action`
    /// or `device_id` the address carries is replaced.
    fn url(&self, device: Option<&str>) -> url::Url {
        const DEVICES_LIST: [&str; 3] = [
            "org.matrix.devices_list",
            "org.matrix.sessions_list",
            "sessions_list",
        ];
        const DEVICE_DELETE: [&str; 3] = [
            "org.matrix.device_delete",
            "org.matrix.session_end",
            "session_end",
        ];
        let names = if device.is_some() {
            DEVICE_DELETE
        } else {
            DEVICES_LIST
        };
        let listed = |name: &str| self.actions.iter().any(|action| action == name);
        let action = if self.actions.is_empty() || listed(names[0]) {
            names[0]
        } else {
            names[1..]
                .iter()
                .copied()
                .find(|name| listed(name))
                .unwrap_or(names[0])
        };
        let mut url = self.base.clone();
        let kept: Vec<(String, String)> = url
            .query_pairs()
            .filter(|(name, _)| name != "action" && name != "device_id")
            .map(|(name, value)| (name.into_owned(), value.into_owned()))
            .collect();
        {
            let mut query = url.query_pairs_mut();
            query
                .clear()
                .extend_pairs(kept)
                .append_pair("action", action);
            if let Some(device) = device {
                query.append_pair("device_id", device);
            }
        }
        url
    }
}

/// A broadcast receiver as a stream of its messages; a receiver that fell
/// behind just carries on.
fn changes(receiver: broadcast::Receiver<()>) -> impl futures_util::Stream<Item = ()> {
    stream::unfold(receiver, |mut receiver| async move {
        match receiver.recv().await {
            Ok(()) | Err(RecvError::Lagged(_)) => Some(((), receiver)),
            Err(RecvError::Closed) => None,
        }
    })
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{
        Device, RowTrust, Served, ServedRow, StoredDevice, StoredIdentity, provider,
        require_listed, row_trust, served_key_is,
    };

    const A: (&str, &str) = ("master-a", "ssk-a");
    const B: (&str, &str) = ("master-b", "ssk-b");

    /// An answer that serves the identity `(master, self-signing key)`, and
    /// the device with this key, its record valid and signed or not by the
    /// stored identity's self-signing key.
    fn served(
        identity: (&'static str, &'static str),
        row: Option<(&str, bool)>,
    ) -> Served<'static> {
        Served {
            master: Some(identity.0),
            self_signing: Some(identity.1),
            row: row.map(|(key, signed)| ServedRow {
                ed25519: Some(key.to_owned()),
                body: Some(body(key)),
                valid: true,
                signed,
            }),
        }
    }

    /// A signed record whose keys are those of `key`.
    fn body(key: &str) -> Value {
        json!({ "keys": { "ed25519:PHONE": key, "curve25519:PHONE": format!("{key}-curve") } })
    }

    fn stored(key: &str) -> Option<StoredDevice> {
        Some(StoredDevice {
            ed25519: Some(key.to_owned()),
            body: Some(body(key)),
        })
    }

    fn identity(identity: (&str, &str), trusted: bool) -> Option<StoredIdentity> {
        Some(StoredIdentity {
            master: Some(identity.0.to_owned()),
            self_signing: Some(identity.1.to_owned()),
            trusted,
        })
    }

    fn trust(verified: Option<bool>) -> RowTrust {
        RowTrust {
            has_keys: Some(true),
            key: verified.is_some().then(|| "phone-a".to_owned()),
            keys_changed: false,
            verified,
            error: false,
        }
    }

    const UNRESOLVED: RowTrust = RowTrust {
        has_keys: Some(true),
        verified: None,
        error: false,
        key: None,
        keys_changed: false,
    };

    #[test]
    fn a_row_is_verified_only_by_the_record_served_now_under_a_trusted_identity() {
        let a = identity(A, true);
        let phone = stored("phone-a");
        let signed = || Some(served(A, Some(("phone-a", true))));
        assert_eq!(
            row_trust(signed(), Ok(&phone), Ok(&a), false),
            trust(Some(true))
        );
        // The record served now is not signed, whatever the SDK stored.
        assert_eq!(
            row_trust(
                Some(served(A, Some(("phone-a", false)))),
                Ok(&phone),
                Ok(&a),
                false
            ),
            trust(Some(false))
        );
        // Signed by an identity this device does not hold as verified, as
        // after a replacement it did not agree to, or before this device is
        // verified: this device vouches for no device.
        let untrusted = identity(A, false);
        assert_eq!(
            row_trust(signed(), Ok(&phone), Ok(&untrusted), false),
            UNRESOLVED
        );
        // The ID used again with new keys after a reset, the SDK holding the
        // old ones and the identity it served not taken in yet: the keys
        // changed, and nothing is vouched for.
        assert_eq!(
            row_trust(
                Some(served(B, Some(("phone-b", true)))),
                Ok(&phone),
                Ok(&a),
                false
            ),
            RowTrust {
                key: Some("phone-b".to_owned()),
                keys_changed: true,
                ..UNRESOLVED
            }
        );
        // The same device, the identity replaced or its self-signing key
        // alone.
        for replaced in [B, ("master-a", "ssk-b")] {
            assert_eq!(
                row_trust(
                    Some(served(replaced, Some(("phone-a", true)))),
                    Ok(&phone),
                    Ok(&a),
                    false
                ),
                UNRESOLVED
            );
        }
        // A changed key the SDK refused, under an identity it took in and
        // holds as verified: unverified, signed or not, and the keys changed.
        let b = identity(B, true);
        for signed in [true, false] {
            assert_eq!(
                row_trust(
                    Some(served(B, Some(("phone-b", signed)))),
                    Ok(&phone),
                    Ok(&b),
                    false
                ),
                RowTrust {
                    verified: Some(false),
                    key: Some("phone-b".to_owned()),
                    keys_changed: true,
                    ..UNRESOLVED
                }
            );
        }
        // Not vouching (this device not verified): the keys changed, no badge.
        assert_eq!(
            row_trust(
                Some(served(B, Some(("phone-b", true)))),
                Ok(&phone),
                Ok(&identity(B, false)),
                false
            ),
            RowTrust {
                key: Some("phone-b".to_owned()),
                keys_changed: true,
                ..UNRESOLVED
            }
        );
        // A changed key without the device's own valid signature is no
        // device at all: unresolved, as before.
        let mut forged_change = served(B, Some(("phone-b", true)));
        forged_change.row.as_mut().unwrap().valid = false;
        assert_eq!(
            row_trust(Some(forged_change), Ok(&phone), Ok(&b), false),
            UNRESOLVED
        );
        // A genuinely signed record with the same Ed25519 key and another
        // Curve25519 key than the one the SDK holds and encrypts for.
        let mut other_curve = served(A, Some(("phone-a", true)));
        other_curve.row.as_mut().unwrap().body =
            Some(json!({ "keys": { "ed25519:PHONE": "phone-a", "curve25519:PHONE": "other" } }));
        assert_eq!(
            row_trust(Some(other_curve), Ok(&phone), Ok(&a), false),
            UNRESOLVED
        );
        // A record without its own valid signature.
        let mut forged = served(A, Some(("phone-a", true)));
        forged.row.as_mut().unwrap().valid = false;
        assert_eq!(
            row_trust(Some(forged), Ok(&phone), Ok(&a), false),
            UNRESOLVED
        );
        // Served, not stored yet; stored, no longer served.
        assert_eq!(row_trust(signed(), Ok(&None), Ok(&a), false), UNRESOLVED);
        assert_eq!(
            row_trust(Some(served(A, None)), Ok(&phone), Ok(&a), false),
            RowTrust {
                has_keys: None,
                ..UNRESOLVED
            }
        );
        // No keys anywhere: it cannot be verified.
        assert_eq!(
            row_trust(Some(served(A, None)), Ok(&None), Ok(&a), false),
            RowTrust {
                has_keys: Some(false),
                verified: Some(false),
                error: false,
                key: None,
                keys_changed: false,
            }
        );
    }

    #[test]
    fn a_served_self_signing_key_counts_only_as_the_masters_subkey() {
        use matrix_sdk_base::crypto::vodozemac::Ed25519SecretKey;
        let user = matrix_sdk::ruma::user_id!("@me:example.org");
        let (master, subkey) = (Ed25519SecretKey::new(), Ed25519SecretKey::new());
        let master_key = master.public_key().to_base64();
        let mut key = json!({
            "user_id": user,
            "usage": ["self_signing"],
            "keys": { format!("ed25519:{}", subkey.public_key().to_base64()):
                subkey.public_key().to_base64() },
        });
        let canonical = matrix_sdk::ruma::CanonicalJsonValue::try_from(key.clone())
            .unwrap()
            .to_string();
        key["signatures"][user.as_str()][format!("ed25519:{master_key}")] =
            json!(master.sign(canonical.as_bytes()).to_base64());
        assert!(served_key_is(&key, user, "self_signing", Some(&master_key)));
        let another_master = Ed25519SecretKey::new().public_key().to_base64();
        assert!(!served_key_is(
            &key,
            user,
            "self_signing",
            Some(&another_master)
        ));
        assert!(!served_key_is(
            &key,
            user,
            "user_signing",
            Some(&master_key)
        ));
        let mut unsigned = key.clone();
        unsigned["signatures"] = json!({});
        assert!(!served_key_is(
            &unsigned,
            user,
            "self_signing",
            Some(&master_key)
        ));
        let mut changed = key.clone();
        changed["usage"] = json!(["self_signing", "user_signing"]);
        assert!(!served_key_is(
            &changed,
            user,
            "self_signing",
            Some(&master_key)
        ));
        let other_user = matrix_sdk::ruma::user_id!("@other:example.org");
        assert!(!served_key_is(
            &key,
            other_user,
            "self_signing",
            Some(&master_key)
        ));
    }

    #[test]
    fn a_row_without_a_current_answer_is_never_verified() {
        let phone = stored("phone-a");
        let a = identity(A, true);
        let failed = RowTrust {
            has_keys: Some(true),
            verified: None,
            error: true,
            key: None,
            keys_changed: false,
        };
        assert_eq!(row_trust(None, Ok(&phone), Ok(&a), false), failed);
        let now = || Some(served(A, Some(("phone-a", true))));
        assert_eq!(row_trust(now(), Err(()), Ok(&a), false), failed);
        assert_eq!(row_trust(now(), Ok(&phone), Err(()), false), failed);
        // No identity: served none and stored none says unverified; one
        // the SDK has not taken in yet says nothing.
        let none = Served {
            master: None,
            self_signing: None,
            ..served(A, Some(("phone-a", false)))
        };
        assert_eq!(
            row_trust(Some(none), Ok(&phone), Ok(&None), false),
            trust(Some(false))
        );
        assert_eq!(row_trust(now(), Ok(&phone), Ok(&None), false), UNRESOLVED);
        assert_eq!(row_trust(now(), Ok(&phone), Ok(&a), true), UNRESOLVED);
    }

    /// A new subscription, and a list that cannot be read again, show the
    /// last rows of the sign-in with their trust, as `Checking` and then
    /// `Error`: never blanked to unknown while trust is read again.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_recheck_keeps_the_last_trust_shown() {
        use std::{sync::Arc, time::Duration};

        use dirac_protocol::{
            Down,
            devices::{DeviceList, DeviceListStatus},
        };
        use tokio::sync::mpsc;

        use crate::conn::{Connection, Emitter};

        // The homeserver does not answer the list: every read fails.
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|_| None).await;
        let known = Device {
            device_id: "PHONE".into(),
            display_name: Some("Phone".into()),
            last_seen_ts: None,
            last_seen_ip: None,
            current: false,
            has_keys: Some(true),
            verified: Some(true),
            ed25519_key: Some("PHONEKEY".into()),
            verification_error: false,
            keys_changed: false,
        };
        *active.device_descriptions.lock().unwrap() = vec![known.clone()];
        let (sender, mut snapshots) = mpsc::unbounded_channel();
        let connection = Connection::new(Arc::new(move |message| {
            let _ = sender.send(message);
        }));
        let stream = tokio::spawn({
            let active = active.clone();
            async move {
                let emitter = Emitter::new(connection, 1);
                active.devices_stream(&emitter).await
            }
        });
        let mut next = async || {
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    if let Some(Down::Snap { data, .. }) = snapshots.recv().await {
                        return serde_json::from_value::<DeviceList>(data).expect("a device list");
                    }
                }
            })
            .await
            .expect("a device list in time")
        };
        let first = next().await;
        assert_eq!(first.status, DeviceListStatus::Checking);
        assert_eq!(first.devices, vec![known.clone()]);
        let failed = next().await;
        assert_eq!(failed.status, DeviceListStatus::Error);
        assert_eq!(failed.devices, vec![known]);
        stream.abort();
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn an_action_cannot_submit_an_id_missing_from_the_latest_list() {
        let id = matrix_sdk::ruma::device_id!("REMOVED");
        assert!(require_listed([id], &[]).is_err());
    }

    fn metadata(changes: Value) -> Value {
        let mut value = json!({
            "issuer": "https://auth.example.org/",
            "authorization_endpoint": "https://auth.example.org/authorize",
            "token_endpoint": "https://auth.example.org/token",
            "revocation_endpoint": "https://auth.example.org/revoke",
            "registration_endpoint": "https://auth.example.org/register",
            "response_types_supported": ["code"],
            "response_modes_supported": ["query", "fragment"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "code_challenge_methods_supported": ["S256"],
            "account_management_uri": "https://auth.example.org/account/",
            "account_management_actions_supported": [
                "org.matrix.devices_list",
                "org.matrix.device_delete",
            ],
        });
        for (key, change) in changes.as_object().unwrap() {
            if change.is_null() {
                value.as_object_mut().unwrap().remove(key);
            } else {
                value[key] = change.clone();
            }
        }
        value
    }

    fn url(metadata: &Value, device: Option<&str>) -> Option<String> {
        provider(metadata).map(|provider| provider.url(device).into())
    }

    #[test]
    fn the_pages_carry_the_action_and_the_device() {
        let stable = metadata(json!({}));
        assert_eq!(
            url(&stable, None).as_deref(),
            Some("https://auth.example.org/account/?action=org.matrix.devices_list")
        );
        assert_eq!(
            url(&stable, Some("PHONE+1")).as_deref(),
            Some(
                "https://auth.example.org/account/?action=org.matrix.device_delete\
                 &device_id=PHONE%2B1"
            )
        );
        // An address that has a query of its own keeps it; an action or device
        // of its own is replaced.
        let query = metadata(json!({
            "account_management_uri": "https://auth.example.org/account?lang=en&action=x&device_id=OTHER",
        }));
        assert_eq!(
            url(&query, Some("PHONE")).as_deref(),
            Some(
                "https://auth.example.org/account?lang=en&action=org.matrix.device_delete\
                 &device_id=PHONE"
            )
        );
    }

    #[test]
    fn a_provider_that_lists_only_older_names_gets_those() {
        for (list, delete) in [
            ("org.matrix.sessions_list", "org.matrix.session_end"),
            ("sessions_list", "session_end"),
        ] {
            let older = metadata(json!({ "account_management_actions_supported": [list, delete] }));
            assert_eq!(
                url(&older, None),
                Some(format!("https://auth.example.org/account/?action={list}"))
            );
            assert_eq!(
                url(&older, Some("PHONE")),
                Some(format!(
                    "https://auth.example.org/account/?action={delete}&device_id=PHONE"
                ))
            );
        }
        // None listed: the stable names.
        let none = metadata(json!({ "account_management_actions_supported": null }));
        assert_eq!(
            url(&none, None).as_deref(),
            Some("https://auth.example.org/account/?action=org.matrix.devices_list")
        );
    }

    #[test]
    fn without_an_account_page_the_issuer_is_opened() {
        let issuer = metadata(json!({ "account_management_uri": null }));
        assert_eq!(
            url(&issuer, None).as_deref(),
            Some("https://auth.example.org/?action=org.matrix.devices_list")
        );
    }

    #[test]
    fn metadata_v1_9_3_refused_offers_nothing() {
        for missing in [
            json!({ "registration_endpoint": null }),
            json!({ "revocation_endpoint": null }),
            json!({ "response_modes_supported": null }),
            json!({ "response_modes_supported": ["query"] }),
            json!({ "response_types_supported": ["token"] }),
            json!({ "grant_types_supported": ["authorization_code"] }),
            json!({ "code_challenge_methods_supported": ["plain"] }),
            json!({ "account_management_uri": 7 }),
            json!({ "account_management_actions_supported": "org.matrix.devices_list" }),
            json!({ "prompt_values_supported": [1] }),
        ] {
            assert_eq!(url(&metadata(missing.clone()), None), None, "{missing}");
        }
    }

    #[test]
    fn only_an_https_page_of_the_issuer_is_opened() {
        for elsewhere in [
            "http://auth.example.org/account/",
            "https://phish.example.net/account/",
            "https://auth.example.org:8443/account/",
            "https://someone:secret@auth.example.org/account/",
            "javascript:alert(1)",
        ] {
            let other = metadata(json!({ "account_management_uri": elsewhere }));
            assert_eq!(url(&other, None), None, "{elsewhere}");
            assert_eq!(url(&other, Some("PHONE")), None, "{elsewhere}");
        }
        let plain = metadata(json!({
            "issuer": "http://auth.example.org/",
            "account_management_uri": null,
        }));
        assert_eq!(url(&plain, None), None);
    }
}
