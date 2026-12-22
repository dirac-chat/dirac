//! The devices the account is logged in on.

use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
    time::Duration,
};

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
        time::Instant,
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

    /// The devices the homeserver lists now, and the latest word on their
    /// keys, asked for as well: a row is verified only while that answer says
    /// so, read against the keys this device holds, so that a device ID used
    /// again after a reset, or keys the SDK has not taken in yet, never show
    /// a badge of the past.
    async fn ask_devices(&self) -> Result<(Vec<device::Device>, OwnKeysEvidence)> {
        let listed = self.listed_devices().await?;
        // One that is gone is new when its ID is used again.
        self.devices_with_keys
            .lock()
            .unwrap()
            .retain(|id| listed.iter().any(|device| device.device_id == id.as_str()));
        let answered = self.ask_own_keys().await.is_some();
        let mut evidence = self.served_own_keys.lock().unwrap().clone();
        if !answered {
            evidence.answer = None;
        }
        Ok((listed, evidence))
    }

    /// The rows of the `listed` devices under the answer `served` about
    /// their keys, read from the store without asking the homeserver.
    async fn device_rows(
        &self,
        listed: Vec<device::Device>,
        served: Option<Arc<ServedKeys>>,
    ) -> Vec<Device> {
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
        let had_keys = self.devices_with_keys.lock().unwrap().clone();
        let devices: Vec<Device> = listed
            .into_iter()
            .map(|device| {
                let stored = keys.as_ref().map(|keys| {
                    keys.get(&device.device_id)
                        .filter(|device| !device.is_deleted())
                        .map(|device| StoredDevice {
                            ed25519: device.ed25519_key().map(|key| key.to_base64()),
                            body: signed_body(device.as_device_keys()),
                            signed: device.is_cross_signed_by_owner(),
                        })
                });
                let served = served.as_ref().map(|served| Served {
                    master: served.master.as_deref(),
                    self_signing: served.self_signing.as_deref(),
                    self_signing_wrong: served.self_signing_wrong,
                    row: served_row(
                        served.devices.get(device.device_id.as_str()),
                        stored.as_ref().ok().and_then(Option::as_ref),
                        anchor.as_ref().ok().and_then(Option::as_ref),
                        current == Some(&*device.device_id),
                    ),
                    had_keys: had_keys.contains(device.device_id.as_str()),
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
            .collect();
        let mut with_keys = self.devices_with_keys.lock().unwrap();
        for device in &devices {
            match (device.has_keys, device.verification_error) {
                (Some(true), _) | (None, false) => {
                    with_keys.insert(device.device_id.clone());
                }
                (Some(false), false) => {
                    with_keys.remove(&device.device_id);
                }
                // The homeserver did not answer, or the store: not known, and
                // not taken for a device whose keys went missing, which no
                // later answer would settle.
                (_, true) => {}
            }
        }
        drop(with_keys);
        devices
    }

    pub(super) async fn devices_stream(&self, emitter: &Emitter) -> Result<()> {
        let encryption = self.client.encryption();
        let own = self.user_id.clone();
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
        ]);
        // Every answer about our keys, whoever asked for it.
        let mut answers = self.served_own_keys_answers.subscribe();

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
        // What the last answers left unresolved, and how often that was
        // looked at again.
        let mut unresolved = BTreeMap::new();
        let mut looks = 0;
        // The list as last answered, while the rows can be read again
        // without asking for it, and the number of the answer about its keys
        // they were last read under (`Active::ask_own_keys()`).
        let mut listed = None;
        let mut read_under = 0;
        loop {
            let change = tokio::select! {
                biased;
                change = changes.next() => change,
                result = async {
                    let (devices, served) = match listed.take() {
                        Some(devices) => (devices, self.served_own_keys.lock().unwrap().clone()),
                        None => {
                            // A retry asks the SDK to take the account's keys in
                            // first: what lags behind the homeserver settles that
                            // way, and only a conflict the SDK keeps stays
                            // unresolved.
                            if std::mem::take(&mut ingest) {
                                let _ = self.client.encryption().request_user_identity(&self.user_id).await;
                            }
                            self.ask_devices().await?
                        }
                    };
                    let rows = self.device_rows(devices.clone(), served.answer).await;
                    Ok((devices, served.ticket, rows))
                } => {
                    let result = result.map(|(devices, ticket, rows)| {
                        listed = Some(devices);
                        read_under = ticket;
                        rows
                    });
                    let refused = result.as_ref().is_err_and(refused_for_good);
                    self.publish_devices(emitter, &mut snapshot, result);
                    // Not answered: asked again less and less often, up to
                    // every five minutes, until it is.
                    let unanswered = !refused
                        && (snapshot.status == DeviceListStatus::Error
                            || snapshot.devices.iter().any(|device| device.verification_error));
                    // Answered, with rows whose keys are unresolved, or
                    // refused for good: looked at again a few times, then only
                    // when something changes. What the SDK keeps in conflict,
                    // or a device that is not verified itself cannot tell,
                    // does not resolve by asking.
                    let again = unanswered || {
                        let now = unresolved_rows(&snapshot.devices);
                        if now != unresolved {
                            unresolved = now;
                            looks = 0;
                            backoff = RETRY;
                        }
                        let again = (refused || !unresolved.is_empty()) && looks < LOOKS_AGAIN;
                        looks += u32::from(again);
                        again
                    };
                    let wait = again.then(|| {
                        let wait = backoff;
                        backoff = (backoff * 2).min(LONGEST_RETRY);
                        wait
                    });
                    if !unanswered && !refused && unresolved.is_empty() {
                        backoff = RETRY;
                        looks = 0;
                    }
                    tokio::select! {
                        change = changes.next() => change,
                        // An answer that another part of the account asked
                        // for (its own checks, a recovery, another view of
                        // this list): the rows are read again under it. To
                        // ask again here would make the other views ask in
                        // turn.
                        () = async {
                            while answers.next().await.is_some_and(|answer| answer <= read_under) {}
                        } => continue,
                        () = sleep(wait.unwrap_or_default()), if wait.is_some() => {
                            // Only for what an answer left unresolved.
                            ingest = !unanswered;
                            Some(false)
                        }
                    }
                }
            };
            listed = None;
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
            deactivate: provider.deactivate_url().map(Into::into),
            account: Some(provider.account_url().into()),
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
                    let token = self.client.access_token();
                    let sent = self
                        .client
                        .send(request.clone())
                        .with_request_config(super::auth::with_secret())
                        .await;
                    // An access token that expired just then was refused, so
                    // nothing was done; once its renewal worked, the request
                    // goes once more, with the new one.
                    let sent = match sent {
                        Err(error) if expired_and_renewed(&error, token, &self.client) => {
                            self.client
                                .send(request)
                                .with_request_config(super::auth::with_secret())
                                .await
                        }
                        sent => sent,
                    };
                    sent.map(|_| ()).map_err(Refusal::from_http)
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

/// Whether `error` is the homeserver's refusal of an access token that
/// expired (401 `M_UNKNOWN_TOKEN`) and the client has another one since, its
/// renewal having worked: the request was refused before anything was done.
fn expired_and_renewed(
    error: &matrix_sdk::HttpError,
    before: Option<String>,
    client: &matrix_sdk::Client,
) -> bool {
    let expired = error.as_client_api_error().is_some_and(|api| {
        api.status_code.as_u16() == 401
            && matches!(
                api.error_kind(),
                Some(matrix_sdk::ruma::api::error::ErrorKind::UnknownToken(_))
            )
    });
    expired && before.is_some() && client.access_token() != before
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

/// How often what the homeserver did answer, but the SDK or this device
/// cannot settle by it, is looked at again without anything having changed.
const LOOKS_AGAIN: u32 = 5;

/// Whether the homeserver refused the list for a reason that asking again
/// does not change.
fn refused_for_good(error: &BackendError) -> bool {
    error.matrix.as_ref().is_some_and(|matrix| {
        matches!(matrix.status, 400..=499) && !matches!(matrix.status, 401 | 408 | 425 | 429)
    })
}

/// The rows whose keys or trust are not known: which, and what of them,
/// whatever order the homeserver listed them in.
fn unresolved_rows(devices: &[Device]) -> BTreeMap<String, Option<bool>> {
    devices
        .iter()
        .filter(|device| {
            device.has_keys.is_none()
                || (device.has_keys == Some(true) && device.verified.is_none())
        })
        .map(|device| (device.device_id.clone(), device.has_keys))
        .collect()
}

/// What the homeserver served of the account's keys in one completed key
/// query: each device, and the identity's master and self-signing keys,
/// unpadded base64.
#[derive(Debug, Default)]
pub(crate) struct ServedKeys {
    devices: HashMap<String, ServedDevice>,
    master: Option<String>,
    self_signing: Option<String>,
    /// The self-signing key carries a wrong signature of the master key.
    self_signing_wrong: bool,
}

/// The latest complete answer about the account's own keys, and the number
/// of the query it answered, see `Active::ask_own_keys()`.
#[derive(Clone, Debug, Default)]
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
    /// It carries a signature of its own that is wrong.
    self_signature_wrong: bool,
}

/// A signature on something the homeserver served. One that is missing says
/// nothing: signatures are never taken back in Matrix, so an answer without
/// one is incomplete. One that is wrong is a fact.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Signed {
    Missing,
    Wrong,
    Right,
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

/// The signature of `user_id` on `object`, as served, under the Ed25519 key
/// `key`, unpadded base64, whose ID is `key_id`.
fn signed_by(object: &Value, user_id: &UserId, key_id: &str, key: &str) -> Signed {
    use matrix_sdk_base::crypto::vodozemac::{Ed25519PublicKey, Ed25519Signature};
    let Some(signature) = object["signatures"][user_id.as_str()].get(key_id) else {
        return Signed::Missing;
    };
    let mut body = object.clone();
    if let Some(fields) = body.as_object_mut() {
        fields.remove("signatures");
        fields.remove("unsigned");
    }
    let (Ok(canonical), Ok(key), Some(Ok(signature))) = (
        matrix_sdk::ruma::CanonicalJsonValue::try_from(body),
        Ed25519PublicKey::from_base64(key),
        signature.as_str().map(Ed25519Signature::from_base64),
    ) else {
        return Signed::Wrong;
    };
    if key
        .verify(canonical.to_string().as_bytes(), &signature)
        .is_ok()
    {
        Signed::Right
    } else {
        Signed::Wrong
    }
}

/// Whether the cross-signing key `key`, as served, belongs to `user_id` and
/// is for `usage`.
fn served_key_is(key: &Value, user_id: &UserId, usage: &str) -> bool {
    key["user_id"] == user_id.as_str()
        && key["usage"]
            .as_array()
            .is_some_and(|usages| usages.iter().any(|u| u == usage))
}

impl ServedDevice {
    /// The signature of the self-signing key of the identity this device
    /// holds (`anchor`) on the device's served record.
    fn signed_under(&self, anchor: &Anchor) -> Signed {
        let Some(keys) = &self.keys else {
            return Signed::Missing;
        };
        if anchor.self_signing_key.verify_device_keys(keys).is_ok() {
            return Signed::Right;
        }
        let key_id = anchor
            .self_signing
            .as_ref()
            .map(|key| format!("ed25519:{key}"));
        let there = keys
            .signatures
            .get(&keys.user_id)
            .is_some_and(|signatures| {
                signatures
                    .keys()
                    .any(|id| Some(id.as_str()) == key_id.as_deref())
            });
        if there {
            Signed::Wrong
        } else {
            Signed::Missing
        }
    }

    /// The device as a row reads it: whether its served record, the very one
    /// whose key the row compares, is signed by the self-signing key of the
    /// identity this device holds (`anchor`).
    fn as_seen_under(&self, anchor: Option<&Anchor>) -> ServedRow {
        ServedRow {
            ed25519: self.ed25519.clone(),
            body: self.keys.as_ref().and_then(signed_body),
            valid: self.keys.is_some(),
            signed: anchor.map_or(Signed::Missing, |anchor| self.signed_under(anchor)),
        }
    }

    /// Whether the record came without its keys or its own signature, and
    /// with nothing against the keys `stored`: it says nothing of the device.
    fn incomplete(&self, stored: &StoredDevice) -> bool {
        self.keys.is_none()
            && !self.self_signature_wrong
            && (self.ed25519.is_none() || self.ed25519 == stored.ed25519)
    }
}

/// The record a row of the list is checked by: the one served, or the one
/// the SDK holds where the answer served an incomplete one, or left out this
/// very device (`current`), which is there to ask.
fn served_row(
    served: Option<&ServedDevice>,
    stored: Option<&StoredDevice>,
    anchor: Option<&Anchor>,
    current: bool,
) -> Option<ServedRow> {
    match (served, stored) {
        (Some(served), Some(stored)) if served.incomplete(stored) => Some(stored.as_served()),
        (Some(served), _) => Some(served.as_seen_under(anchor)),
        (None, Some(stored)) if current => Some(stored.as_served()),
        (None, _) => None,
    }
}

impl ServedKeys {
    /// Whether this answer serves another identity than the one with these
    /// keys, or a wrong signature on it. One left out is not another one.
    fn contradicts_identity(&self, master: Option<&str>, self_signing: Option<&str>) -> bool {
        self.self_signing_wrong
            || another(self.master.as_deref(), master)
            || another(self.self_signing.as_deref(), self_signing)
    }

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
            .filter(|key| served_key_is(key, user_id, "master"))
            .and_then(|key| only_key(&key));
        // A served self-signing key counts only as the subkey of the served
        // master key: an identity served without that link, or with keys of
        // another user or use, is not the stored one.
        let self_signing = response
            .self_signing_keys
            .get(user_id)
            .map(json)
            .filter(|key| served_key_is(key, user_id, "self_signing"));
        let link = match (&self_signing, &master) {
            (Some(key), Some(master)) => {
                signed_by(key, user_id, &format!("ed25519:{master}"), master)
            }
            _ => Signed::Missing,
        };
        Self {
            devices: response
                .device_keys
                .get(user_id)
                .into_iter()
                .flatten()
                .map(|(device_id, raw)| {
                    let record = json(raw);
                    let key_id = format!("ed25519:{device_id}");
                    let ed25519 = record["keys"][&key_id].as_str().map(ToOwned::to_owned);
                    let self_signature_wrong = ed25519.as_ref().is_some_and(|key| {
                        signed_by(&record, user_id, &key_id, key) == Signed::Wrong
                    });
                    let keys = raw.deserialize_as::<DeviceKeys>().ok().filter(|keys| {
                        keys.user_id == *user_id
                            && keys.device_id == *device_id
                            && DeviceData::try_from(keys).is_ok()
                    });
                    let device = ServedDevice {
                        ed25519,
                        keys,
                        self_signature_wrong,
                    };
                    (device_id.to_string(), device)
                })
                .collect(),
            master,
            self_signing: self_signing
                .filter(|_| link == Signed::Right)
                .and_then(|key| only_key(&key)),
            self_signing_wrong: link == Signed::Wrong,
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
    /// The stored record is signed by the stored identity.
    signed: bool,
}

impl StoredDevice {
    /// The stored record as one that was served.
    fn as_served(&self) -> ServedRow {
        ServedRow {
            ed25519: self.ed25519.clone(),
            body: self.body.clone(),
            valid: true,
            signed: if self.signed {
                Signed::Right
            } else {
                Signed::Missing
            },
        }
    }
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
    /// The signature of the stored identity's self-signing key on the record.
    signed: Signed,
}

/// One completed answer, as a row reads it.
#[derive(Debug)]
struct Served<'a> {
    master: Option<&'a str>,
    self_signing: Option<&'a str>,
    /// See `ServedKeys::self_signing_wrong`.
    self_signing_wrong: bool,
    /// The device, if the answer served it, see [`served_row`].
    row: Option<ServedRow>,
    /// The last list had the device with keys, or with keys unresolved.
    had_keys: bool,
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

/// Whether `served` is there and is another key than `held`.
fn another(served: Option<&str>, held: Option<&str>) -> bool {
    served.is_some() && served != held
}

/// A row's trust from what the homeserver serves now (`None`: the query
/// failed) and what the SDK stores (`Err`: the store could not be read).
///
/// Verified only when the record served for the device carries its own
/// signature and is signed by the self-signing key of the identity this
/// device holds as verified, no other identity being served, and the
/// record being the one the SDK holds for it: every key and field the
/// device's signature covers, not its Ed25519 key alone. What the answer
/// leaves out (the signature, a key of the identity, the record) says
/// nothing against what the SDK holds: an incomplete answer never turns a
/// verified device unverified, only a fact does (another identity, other
/// keys, a signature that is wrong). A device the SDK has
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
        // The last list had it with keys, and the SDK dropped them with an
        // answer that left them out: not known now.
        (None, None) if served.had_keys => return unresolved(None),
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
    // The very record the SDK holds: a signature it has of it stands where
    // the answer came without one.
    let signed = match row.signed {
        Signed::Right => true,
        Signed::Wrong => false,
        Signed::Missing => stored.signed,
    };
    let verified = if identity_missing {
        // A server-confirmed missing identity: nothing vouches for a device.
        (!signed).then_some(false)
    } else {
        match identity {
            Some(identity)
                if identity.master.is_some()
                    && !served.self_signing_wrong
                    && !another(served.master, identity.master.as_deref())
                    && !another(served.self_signing, identity.self_signing.as_deref()) =>
            {
                // This device vouches for a device only through an
                // identity it holds as verified; through another, what a
                // device is stays unknown here.
                identity.trusted.then_some(signed)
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

/// How long until the SDK is told again of a signature the homeserver lost;
/// it uploads one no more often either.
const LOSS_AGAIN: Duration = Duration::from_secs(60 * 60);

impl Active {
    /// Whether the latest answer about the account's keys serves this device
    /// without the signature of its identity, which the store has: the
    /// homeserver had it and lost it.
    async fn own_signature_lost(&self) -> bool {
        let served = self.served_own_keys.lock().unwrap().answer.clone();
        let (Some(served), Some(device_id)) = (served, self.client.device_id()) else {
            return false;
        };
        let encryption = self.client.encryption();
        let (Ok(Some(stored)), Ok(Some(identity))) = (
            encryption.get_own_device().await,
            encryption.get_user_identity(&self.user_id).await,
        ) else {
            return false;
        };
        stored.is_verified_with_cross_signing()
            && served
                .devices
                .get(device_id.as_str())
                .is_some_and(|device| {
                    device.keys.is_some()
                        && device.signed_under(&Anchor::of(&identity)) == Signed::Missing
                })
    }
}

/// Whether the latest answer about the account's keys contradicts what this
/// device holds of itself: it serves other keys of this device, another
/// identity than the stored one, or a wrong signature on either. A
/// contradiction withdraws this device's verification at once, until an
/// answer and the store agree again.
///
/// Only such a fact does. An answer that leaves something out (this device,
/// its signature, the identity or a part of it) is incomplete and says
/// nothing: a verified device never turns unverified for it. The other way
/// round, a right signature the store lacks (`signed_in_store`), as after a
/// wrong one, is one the SDK has to take in.
pub(super) fn contradicts_own_keys(
    served: &ServedKeys,
    device_id: &str,
    stored: &DeviceKeys,
    identity: Option<&UserIdentity>,
    signed_in_store: bool,
) -> bool {
    contradicts(
        served,
        device_id,
        stored,
        identity.map(Anchor::of).as_ref(),
        signed_in_store,
    )
}

fn contradicts(
    served: &ServedKeys,
    device_id: &str,
    stored: &DeviceKeys,
    anchor: Option<&Anchor>,
    signed_in_store: bool,
) -> bool {
    let device = served.devices.get(device_id);
    if device.is_some_and(|device| {
        device.self_signature_wrong
            || device
                .keys
                .as_ref()
                .is_some_and(|keys| signed_body(keys) != signed_body(stored))
    }) {
        return true;
    }
    anchor.is_some_and(|anchor| {
        served.contradicts_identity(anchor.master.as_deref(), anchor.self_signing.as_deref())
            || device.is_some_and(|device| match device.signed_under(anchor) {
                Signed::Right => !signed_in_store,
                Signed::Wrong => true,
                Signed::Missing => false,
            })
    })
}

/// Asks the homeserver for the account's keys when the account starts and
/// whenever the SDK takes in a change to them, so that an answer that
/// contradicts this device's own keys withdraws its verification (see
/// `Active::own_device_verification()`). Without an answer it asks again,
/// less and less often, until there is one. While the latest answer
/// contradicts this device's keys, it asks again a few times (`LOOKS_AGAIN`);
/// after that the verification stays withdrawn until a later answer or
/// change settles it.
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
                    async move { ours.then_some(true) }
                }),
        ),
        boxed(
            stream::iter(encryption.user_identities_stream().await.ok())
                .flatten()
                .filter_map(move |updates| {
                    let ours = updates.new.contains_key(&identities_own)
                        || updates.changed.contains_key(&identities_own);
                    async move { ours.then_some(true) }
                }),
        ),
        // Every answer of the SDK's own queries about our keys, also one
        // that changed nothing in the store (that left out this device, or
        // served keys the SDK refused). The first item is the count now.
        // The answers to this task's own asks come here too: they begin no
        // new round of retries.
        boxed(
            stream::iter(encryption.own_keys_answers().await.ok())
                .flatten()
                .skip(1)
                .map(|_| false),
        ),
    ]);
    // What any caller keeps as the latest word: one that contradicts this
    // device's keys keeps the retry going.
    let mut kept = active.served_own_keys_answers.subscribe();
    let mut backoff = RETRY;
    let mut ingest = false;
    let mut looks = 0;
    let mut told_of_loss: Option<Instant> = None;
    loop {
        // The SDK takes the keys in anew first: a right signature after a
        // wrong one settles only that way.
        if std::mem::take(&mut ingest) {
            let _ = encryption.request_user_identity(&active.user_id).await;
        }
        // Until this ask, or a later one, is answered, what an earlier answer
        // said is no word on what the change was.
        let asked = active
            .own_keys_tickets
            .load(std::sync::atomic::Ordering::SeqCst);
        let mut answered = active.ask_own_keys().await.is_some();
        // The SDK uploads a signature of this device that the homeserver
        // lost again, but only an answer to a query of its own tells it.
        if told_of_loss.is_none_or(|at| at.elapsed() >= LOSS_AGAIN)
            && active.own_signature_lost().await
        {
            told_of_loss = Some(Instant::now());
            let _ = encryption.request_user_identity(&active.user_id).await;
        }
        // Not settled while there is no answer, the latest one contradicts
        // this device's keys, or the store cannot be read.
        let mut agree = active.own_keys_agree().await;
        loop {
            let contradicted = answered && matches!(agree, Ok(Some(false)));
            if answered && matches!(agree, Ok(Some(true))) {
                backoff = RETRY;
                looks = 0;
            }
            let unsettled = match agree {
                _ if !answered => true,
                Ok(Some(true)) => false,
                Ok(Some(false)) => looks < LOOKS_AGAIN,
                Ok(None) | Err(_) => true,
            };
            let again = async {
                if unsettled {
                    sleep(backoff).await;
                } else {
                    std::future::pending::<()>().await;
                }
            };
            tokio::select! {
                change = changes.next() => {
                    let Some(changed) = change else {
                        return;
                    };
                    if changed {
                        backoff = RETRY;
                        looks = 0;
                    }
                    break;
                }
                () = again => {
                    backoff = (backoff * 2).min(LONGEST_RETRY);
                    ingest = contradicted;
                    looks += u32::from(contradicted);
                    break;
                }
                answer = kept.next() => {
                    let Some(answer) = answer else {
                        return;
                    };
                    answered |= answer > asked;
                    agree = active.own_keys_agree().await;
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
        let listed = |name: &str| self.listed(name);
        let action = if self.actions.is_empty() || listed(names[0]) {
            names[0]
        } else {
            names[1..]
                .iter()
                .copied()
                .find(|name| listed(name))
                .unwrap_or(names[0])
        };
        self.with_action(Some(action), device)
    }

    fn listed(&self, action: &str) -> bool {
        self.actions.iter().any(|listed| listed == action)
    }

    /// The page that closes the account for good, when the provider lists
    /// that action or lists none.
    fn deactivate_url(&self) -> Option<url::Url> {
        const DEACTIVATE: &str = "org.matrix.account_deactivate";
        (self.actions.is_empty() || self.listed(DEACTIVATE))
            .then(|| self.with_action(Some(DEACTIVATE), None))
    }

    /// The provider's page of the account: its profile, when the provider
    /// lists that action, else its page as named.
    fn account_url(&self) -> url::Url {
        const PROFILE: &str = "org.matrix.profile";
        self.with_action(self.listed(PROFILE).then_some(PROFILE), None)
    }

    /// The account management page with `action` and `device` in its query,
    /// in place of any it carries.
    fn with_action(&self, action: Option<&str>, device: Option<&str>) -> url::Url {
        let mut url = self.base.clone();
        let kept: Vec<(String, String)> = url
            .query_pairs()
            .filter(|(name, _)| name != "action" && name != "device_id")
            .map(|(name, value)| (name.into_owned(), value.into_owned()))
            .collect();
        if kept.is_empty() && action.is_none() {
            url.set_query(None);
            return url;
        }
        {
            let mut query = url.query_pairs_mut();
            query.clear().extend_pairs(kept);
            if let Some(action) = action {
                query.append_pair("action", action);
            }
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
    use matrix_sdk_base::crypto::vodozemac::Ed25519SecretKey;
    use serde_json::{Value, json};

    use super::{
        Anchor, Device, RowTrust, Served, ServedKeys, ServedRow, Signed, StoredDevice,
        StoredIdentity, contradicts, provider, require_listed, row_trust, served_key_is,
        served_row, signed_by,
    };

    const A: (&str, &str) = ("master-a", "ssk-a");
    const B: (&str, &str) = ("master-b", "ssk-b");

    /// An answer that serves the identity `(master, self-signing key)`, and
    /// the device with this key, its record valid, with the signature of the
    /// stored identity's self-signing key or a wrong one.
    fn served(
        identity: (&'static str, &'static str),
        row: Option<(&str, bool)>,
    ) -> Served<'static> {
        Served {
            master: Some(identity.0),
            self_signing: Some(identity.1),
            self_signing_wrong: false,
            row: row.map(|(key, signed)| ServedRow {
                ed25519: Some(key.to_owned()),
                body: Some(body(key)),
                valid: true,
                signed: if signed { Signed::Right } else { Signed::Wrong },
            }),
            had_keys: false,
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
            signed: true,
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
        // The record served now carries a wrong signature, whatever the SDK
        // stored.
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

    /// What an answer leaves out never turns a verified row unverified or
    /// blank; a wrong signature, another identity or other keys do.
    #[test]
    fn an_incomplete_answer_leaves_a_verified_row_verified() {
        let a = identity(A, true);
        let phone = stored("phone-a");
        let complete = || served(A, Some(("phone-a", true)));
        let row = |answer: Served<'_>| row_trust(Some(answer), Ok(&phone), Ok(&a), false);

        // The record came without the identity's signature.
        let mut unsigned = complete();
        unsigned.row.as_mut().unwrap().signed = Signed::Missing;
        assert_eq!(row(unsigned), trust(Some(true)));
        // The identity came without one of its keys, or not at all.
        let no_master = Served {
            master: None,
            ..complete()
        };
        assert_eq!(row(no_master), trust(Some(true)));
        let no_self_signing = Served {
            self_signing: None,
            ..complete()
        };
        assert_eq!(row(no_self_signing), trust(Some(true)));
        // A self-signing key with a wrong signature is no missing one.
        let wrong_self_signing = Served {
            self_signing: None,
            self_signing_wrong: true,
            ..complete()
        };
        assert_eq!(row(wrong_self_signing), UNRESOLVED);

        // A device nobody signed is unverified under such an answer too.
        let unsigned_phone = Some(StoredDevice {
            signed: false,
            ..stored("phone-a").unwrap()
        });
        let mut unsigned = complete();
        unsigned.row.as_mut().unwrap().signed = Signed::Missing;
        assert_eq!(
            row_trust(Some(unsigned), Ok(&unsigned_phone), Ok(&a), false),
            trust(Some(false))
        );

        // Left out with its keys, and dropped by the SDK for it: not known,
        // rather than a device without encryption.
        let dropped = Served {
            had_keys: true,
            ..served(A, None)
        };
        assert_eq!(
            row_trust(Some(dropped), Ok(&None), Ok(&a), false),
            RowTrust {
                has_keys: None,
                ..UNRESOLVED
            }
        );
    }

    /// The account's keys as a homeserver serves them, made by the keys they
    /// belong to, and what this device holds of them.
    struct Keys {
        master: Ed25519SecretKey,
        self_signing: Ed25519SecretKey,
        device: Ed25519SecretKey,
    }

    const ME: &str = "@me:example.org";
    const DEVICE: &str = "THISDEVICE";

    fn key_of(secret: &Ed25519SecretKey) -> String {
        secret.public_key().to_base64()
    }

    fn sign(object: &mut Value, key_id: &str, secret: &Ed25519SecretKey) {
        let mut body = object.clone();
        body.as_object_mut().unwrap().remove("signatures");
        let canonical = matrix_sdk::ruma::CanonicalJsonValue::try_from(body)
            .unwrap()
            .to_string();
        object["signatures"][ME][format!("ed25519:{key_id}")] =
            json!(secret.sign(canonical.as_bytes()).to_base64());
    }

    impl Keys {
        fn new() -> Self {
            Self {
                master: Ed25519SecretKey::new(),
                self_signing: Ed25519SecretKey::new(),
                device: Ed25519SecretKey::new(),
            }
        }

        fn cross_signing(secret: &Ed25519SecretKey, usage: &str) -> Value {
            let key = key_of(secret);
            json!({
                "user_id": ME,
                "usage": [usage],
                "keys": { format!("ed25519:{key}"): key },
            })
        }

        /// A complete answer: this device's record with its own signature
        /// and the identity's, and the identity.
        fn answer(&self) -> Value {
            let mut device = json!({
                "user_id": ME,
                "device_id": DEVICE,
                "algorithms": ["m.olm.v1.curve25519-aes-sha2"],
                "keys": {
                    format!("ed25519:{DEVICE}"): key_of(&self.device),
                    format!("curve25519:{DEVICE}"): key_of(&self.device),
                },
            });
            sign(&mut device, DEVICE, &self.device);
            sign(&mut device, &key_of(&self.self_signing), &self.self_signing);
            let mut self_signing = Self::cross_signing(&self.self_signing, "self_signing");
            sign(&mut self_signing, &key_of(&self.master), &self.master);
            json!({
                "device_keys": { ME: { DEVICE: device } },
                "master_keys": { ME: Self::cross_signing(&self.master, "master") },
                "self_signing_keys": { ME: self_signing },
            })
        }

        fn anchor(&self) -> Anchor {
            Anchor {
                master: Some(key_of(&self.master)),
                self_signing: Some(key_of(&self.self_signing)),
                self_signing_key: serde_json::from_value(
                    self.answer()["self_signing_keys"][ME].clone(),
                )
                .unwrap(),
                trusted: true,
            }
        }
    }

    /// What an answer is changed by, and how it is called.
    type Change<'a> = (&'a str, &'a dyn Fn(&mut Value));

    fn served_keys(answer: &Value) -> ServedKeys {
        use matrix_sdk::ruma::api::IncomingResponseExt;
        let response =
            matrix_sdk::ruma::api::client::keys::get_keys::v3::Response::try_from_http_response(
                matrix_sdk::ruma::exports::http::Response::builder()
                    .status(200)
                    .body(answer.to_string().as_bytes())
                    .unwrap(),
            )
            .unwrap();
        ServedKeys::of(&response, matrix_sdk::ruma::user_id!("@me:example.org"))
    }

    /// An answer that leaves out this device, its signature or a part of the
    /// identity says nothing against this device, which stays verified; one
    /// that serves another identity, other keys or a wrong signature does.
    #[test]
    fn only_a_fact_contradicts_this_device_never_a_missing_part() {
        let keys = Keys::new();
        let anchor = keys.anchor();
        let stored = serde_json::from_value(keys.answer()["device_keys"][ME][DEVICE].clone())
            .expect("device keys");
        let contradicts = |answer: &Value| {
            contradicts(&served_keys(answer), DEVICE, &stored, Some(&anchor), true)
        };
        let changed = |change: &dyn Fn(&mut Value)| {
            let mut answer = keys.answer();
            change(&mut answer);
            contradicts(&answer)
        };
        let by_identity = format!("ed25519:{}", key_of(&keys.self_signing));
        let by_itself = format!("ed25519:{DEVICE}");
        let by_master = format!("ed25519:{}", key_of(&keys.master));
        let wrong = Ed25519SecretKey::new().sign(b"something else").to_base64();

        assert!(!contradicts(&keys.answer()), "a complete answer");
        // A right signature the store lacks is still to be taken in.
        assert!(super::contradicts(
            &served_keys(&keys.answer()),
            DEVICE,
            &stored,
            Some(&anchor),
            false,
        ));
        let remove = |object: &mut Value, key: &str| {
            object
                .as_object_mut()
                .unwrap()
                .remove(key)
                .expect("a part to leave out");
        };
        let device = "device_keys";
        let missing: [Change<'_>; 8] = [
            ("the identity's signature", &|answer| {
                remove(
                    &mut answer[device][ME][DEVICE]["signatures"][ME],
                    &by_identity,
                );
            }),
            ("the device's own signature", &|answer| {
                remove(
                    &mut answer[device][ME][DEVICE]["signatures"][ME],
                    &by_itself,
                );
            }),
            ("every signature", &|answer| {
                remove(&mut answer[device][ME][DEVICE], "signatures");
            }),
            ("the device", &|answer| {
                remove(&mut answer[device][ME], DEVICE);
            }),
            ("the devices", &|answer| remove(answer, device)),
            ("the master key", &|answer| remove(answer, "master_keys")),
            ("the self-signing key", &|answer| {
                remove(answer, "self_signing_keys");
            }),
            ("everything", &|answer| *answer = json!({})),
        ];
        for (what, change) in missing {
            assert!(!changed(change), "without {what}");
        }

        let other = Keys::new().answer();
        let facts: [Change<'_>; 6] = [
            ("a wrong signature of the identity", &|answer| {
                answer[device][ME][DEVICE]["signatures"][ME][&by_identity] = json!(wrong);
            }),
            ("a wrong signature of its own", &|answer| {
                answer[device][ME][DEVICE]["signatures"][ME][&by_itself] = json!(wrong);
            }),
            ("a wrong signature of the master key", &|answer| {
                answer["self_signing_keys"][ME]["signatures"][ME][&by_master] = json!(wrong);
            }),
            ("other keys of this device", &|answer| {
                answer[device] = other[device].clone();
            }),
            ("another identity", &|answer| {
                answer["master_keys"] = other["master_keys"].clone();
                answer["self_signing_keys"] = other["self_signing_keys"].clone();
            }),
            ("another master key alone", &|answer| {
                answer["master_keys"] = other["master_keys"].clone();
                remove(answer, "self_signing_keys");
            }),
        ];
        for (what, change) in facts {
            assert!(changed(change), "with {what}");
        }
    }

    /// This device's own row is read from what the SDK holds where the answer
    /// leaves it out; another device's is not, which may have signed out.
    #[test]
    fn a_row_left_out_is_read_from_the_store_only_for_this_device() {
        let keys = Keys::new();
        let anchor = keys.anchor();
        let phone = stored("phone-a").unwrap();
        let own = served_row(None, Some(&phone), Some(&anchor), true).expect("this device");
        assert_eq!(own.signed, Signed::Right);
        assert!(served_row(None, Some(&phone), Some(&anchor), false).is_none());
        assert!(served_row(None, None, Some(&anchor), true).is_none());

        // A record without its own signature is incomplete, not refused.
        let stored = StoredDevice {
            ed25519: Some(key_of(&keys.device)),
            body: Some(body("held")),
            signed: true,
        };
        let mut answer = keys.answer();
        answer["device_keys"][ME][DEVICE]["signatures"] = json!({});
        let served = served_keys(&answer);
        let row = served_row(
            served.devices.get(DEVICE),
            Some(&stored),
            Some(&anchor),
            false,
        )
        .expect("the stored record");
        assert!(row.valid && row.signed == Signed::Right);
    }

    #[test]
    fn a_served_self_signing_key_counts_only_as_the_masters_subkey() {
        let user = matrix_sdk::ruma::user_id!("@me:example.org");
        let (master, subkey) = (Ed25519SecretKey::new(), Ed25519SecretKey::new());
        let master_key = key_of(&master);
        let mut key = Keys::cross_signing(&subkey, "self_signing");
        sign(&mut key, &master_key, &master);
        let link =
            |key: &Value, master: &str| signed_by(key, user, &format!("ed25519:{master}"), master);
        assert!(served_key_is(&key, user, "self_signing"));
        assert!(!served_key_is(&key, user, "user_signing"));
        let other_user = matrix_sdk::ruma::user_id!("@other:example.org");
        assert!(!served_key_is(&key, other_user, "self_signing"));
        assert_eq!(link(&key, &master_key), Signed::Right);
        assert_eq!(
            link(&key, &key_of(&Ed25519SecretKey::new())),
            Signed::Missing
        );
        let mut unsigned = key.clone();
        unsigned["signatures"] = json!({});
        assert_eq!(link(&unsigned, &master_key), Signed::Missing);
        let mut changed = key.clone();
        changed["usage"] = json!(["self_signing", "user_signing"]);
        assert_eq!(link(&changed, &master_key), Signed::Wrong);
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

    /// The snapshots of a new view of the account's devices.
    #[cfg(not(target_family = "wasm"))]
    fn view(
        active: &std::sync::Arc<crate::account::Active>,
    ) -> (
        tokio::task::JoinHandle<crate::error::Result<()>>,
        tokio::sync::watch::Receiver<dirac_protocol::devices::DeviceList>,
    ) {
        use crate::conn::{Connection, Emitter};

        let (sender, snapshots) = tokio::sync::watch::channel(Default::default());
        let connection = Connection::new(std::sync::Arc::new(move |message| {
            if let dirac_protocol::Down::Snap { data, .. } = message {
                let _ = sender.send(serde_json::from_value(data).expect("a device list"));
            }
        }));
        let active = active.clone();
        let stream = tokio::spawn(async move {
            let emitter = Emitter::new(connection, 1);
            active.devices_stream(&emitter).await
        });
        (stream, snapshots)
    }

    /// Two views of the devices, once each has its list, ask for nothing more
    /// of their own. The answer one asked for is read by the other as well,
    /// without asking.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn two_views_do_not_keep_each_other_asking() {
        use std::{sync::Arc, time::Duration};

        use dirac_protocol::devices::DeviceListStatus;

        let keys = Arc::new(std::sync::Mutex::new(json!({ "device_keys": {} })));
        let serving = keys.clone();
        let (account, active, dir, log) =
            crate::account::auth::tests::signed_in(move |received| match received.path.as_str() {
                "/_matrix/client/v3/devices" => {
                    Some((200, json!({ "devices": [{ "device_id": "PHONE" }] })))
                }
                "/_matrix/client/v3/keys/query" => Some((200, serving.lock().unwrap().clone())),
                _ => None,
            })
            .await;
        let lists = || {
            log.lock()
                .unwrap()
                .iter()
                .filter(|request| request.starts_with("GET /_matrix/client/v3/devices"))
                .count()
        };
        let mut views = [view(&active), view(&active)];
        for (_, snapshots) in &mut views {
            tokio::time::timeout(
                Duration::from_secs(10),
                snapshots.wait_for(|list| list.status == DeviceListStatus::Ready),
            )
            .await
            .expect("the list in time")
            .unwrap();
        }
        // What the sign-in still changes has both read again.
        tokio::time::sleep(Duration::from_secs(1)).await;
        let asked = lists();
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(lists(), asked, "the views keep each other asking");

        // Another part of the account learns that the phone has keys now.
        let mut phone = json!({
            "user_id": ME,
            "device_id": "PHONE",
            "algorithms": ["m.olm.v1.curve25519-aes-sha2"],
            "keys": {
                "ed25519:PHONE": key_of(&Ed25519SecretKey::new()),
                "curve25519:PHONE": key_of(&Ed25519SecretKey::new()),
            },
        });
        phone["signatures"] = json!({});
        *keys.lock().unwrap() = json!({ "device_keys": { ME: { "PHONE": phone } } });
        active.ask_own_keys().await.expect("an answer");
        for (_, snapshots) in &mut views {
            tokio::time::timeout(
                Duration::from_secs(3),
                snapshots.wait_for(|list| list.devices[0].has_keys != Some(false)),
            )
            .await
            .expect("the answer is read in time")
            .unwrap();
        }
        assert_eq!(lists(), asked, "no list was asked for again");
        for (stream, _) in views {
            stream.abort();
        }
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A change of this device's keys is asked about until the homeserver
    /// answers, however well the answer before it agreed.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_failed_check_of_the_own_keys_is_tried_again() {
        use std::{
            sync::{
                Arc,
                atomic::{AtomicBool, Ordering::SeqCst},
            },
            time::Duration,
        };

        let down = Arc::new(AtomicBool::new(false));
        let failing = down.clone();
        let (account, active, dir, _) =
            crate::account::auth::tests::signed_in(move |received| match received.path.as_str() {
                "/_matrix/client/v3/keys/query" if failing.load(SeqCst) => Some((502, json!({}))),
                "/_matrix/client/v3/keys/query" => Some((200, json!({ "device_keys": {} }))),
                _ => None,
            })
            .await;
        // The number of the last ask, once it is `at_least`.
        let asked = async |at_least: u64| {
            tokio::time::timeout(super::RETRY * 3, async {
                while active.own_keys_tickets.load(SeqCst) < at_least {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .expect("the homeserver is asked in time");
        };
        asked(1).await;
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(active.own_keys_agree().await.unwrap(), Some(true));
        down.store(true, SeqCst);
        let before = active.own_keys_tickets.load(SeqCst);
        active
            .client
            .encryption()
            .get_own_device()
            .await
            .unwrap()
            .expect("this device")
            .set_local_trust(matrix_sdk_base::crypto::LocalTrust::Verified)
            .await
            .unwrap();
        asked(before + 1).await;
        asked(before + 2).await;
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_order_of_the_list_changes_nothing_unresolved() {
        let row = |id: &str| Device {
            device_id: id.into(),
            display_name: None,
            last_seen_ts: None,
            last_seen_ip: None,
            current: false,
            has_keys: None,
            verified: None,
            ed25519_key: None,
            verification_error: false,
            keys_changed: false,
        };
        let one = super::unresolved_rows(&[row("A"), row("B")]);
        assert_eq!(one.len(), 2);
        assert_eq!(one, super::unresolved_rows(&[row("B"), row("A")]));
    }

    /// A device that had keys, then left the list, is a new one when its ID
    /// is listed again: without keys, not one whose keys went missing.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_device_that_left_is_new_when_its_id_is_used_again() {
        let listed = std::sync::Arc::new(std::sync::Mutex::new(json!([])));
        let serving = listed.clone();
        let (account, active, dir, _) =
            crate::account::auth::tests::signed_in(move |received| match received.path.as_str() {
                "/_matrix/client/v3/devices" => {
                    Some((200, json!({ "devices": *serving.lock().unwrap() })))
                }
                "/_matrix/client/v3/keys/query" => Some((200, json!({ "device_keys": {} }))),
                _ => None,
            })
            .await;
        active
            .devices_with_keys
            .lock()
            .unwrap()
            .insert("PHONE".into());
        active.ask_devices().await.expect("the list without it");
        *listed.lock().unwrap() = json!([{ "device_id": "PHONE" }]);
        let (devices, served) = active.ask_devices().await.expect("the list with it");
        let rows = active.device_rows(devices, served.answer).await;
        assert_eq!(rows[0].has_keys, Some(false));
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

    fn account_pages(metadata: &Value) -> (Option<String>, Option<String>) {
        let provider = provider(metadata).unwrap();
        (
            provider.deactivate_url().map(Into::into),
            Some(provider.account_url().into()),
        )
    }

    #[test]
    fn the_account_is_closed_on_its_page_when_the_provider_offers_it() {
        let listed = metadata(json!({
            "account_management_actions_supported": [
                "org.matrix.profile",
                "org.matrix.account_deactivate",
            ],
        }));
        assert_eq!(
            account_pages(&listed),
            (
                Some(
                    "https://auth.example.org/account/?action=org.matrix.account_deactivate"
                        .to_owned()
                ),
                Some("https://auth.example.org/account/?action=org.matrix.profile".to_owned()),
            )
        );
        // None listed: every action may be there.
        let none = metadata(json!({ "account_management_actions_supported": null }));
        assert_eq!(
            account_pages(&none).0.as_deref(),
            Some("https://auth.example.org/account/?action=org.matrix.account_deactivate")
        );
        // Listed without it: only the account's page, as named, keeping a
        // query of its own.
        let without = metadata(json!({
            "account_management_uri": "https://auth.example.org/account?lang=en&action=x",
        }));
        assert_eq!(
            account_pages(&without),
            (
                None,
                Some("https://auth.example.org/account?lang=en".to_owned())
            )
        );
        let plain = metadata(json!({}));
        assert_eq!(
            account_pages(&plain),
            (None, Some("https://auth.example.org/account/".to_owned()))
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
