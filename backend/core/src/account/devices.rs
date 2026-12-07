//! The devices the account is logged in on.

use std::time::Duration;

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

    async fn devices(&self) -> Result<Vec<Device>> {
        let listed = self.listed_devices().await?;
        // What the homeserver serves now, asked on every read: a row is
        // verified only while the keys this device stores are the ones
        // served, so that a device ID used again after a reset, or keys the
        // SDK has not taken in yet, never show the stored badge.
        let served = match self
            .client
            .send(self.own_keys_request())
            .with_request_config(super::auth::at_once())
            .await
        {
            Ok(response)
                if !response
                    .failures
                    .contains_key(self.user_id.server_name().as_str()) =>
            {
                Some(ServedKeys::of(&response, &self.user_id))
            }
            Ok(_) => None,
            Err(error) => {
                tracing::debug!(%error, "could not ask for the account's keys");
                None
            }
        };
        // Read after the answer: what the SDK took in from it, or from an
        // earlier one, is compared with it.
        let encryption = self.client.encryption();
        let keys = encryption.get_user_devices(&self.user_id).await;
        let identity = encryption.get_user_identity(&self.user_id).await;
        let stored_identity = identity.as_ref().map(|identity| {
            identity.as_ref().map(|identity| StoredIdentity {
                master: identity
                    .master_key()
                    .get_first_key()
                    .map(|key| key.to_base64()),
                self_signing: identity
                    .self_signing_key()
                    .get_first_key()
                    .map(|key| key.to_base64()),
            })
        });
        let identity_missing = self.identity_missing.get();
        let current = self.client.device_id();
        Ok(listed
            .into_iter()
            .map(|device| {
                let stored = keys.as_ref().map(|keys| {
                    keys.get(&device.device_id)
                        .filter(|device| !device.is_deleted())
                        .map(|device| StoredDevice {
                            ed25519: device.ed25519_key().map(|key| key.to_base64()),
                            signed: device.is_cross_signed_by_owner(),
                        })
                });
                let trust = row_trust(
                    device.device_id.as_str(),
                    served.as_ref(),
                    stored.as_ref().map_err(|_| ()),
                    stored_identity.as_ref().map_err(|_| ()),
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
                }
            })
            .collect())
    }

    pub(super) async fn devices_stream(&self, emitter: &Emitter) -> Result<()> {
        let encryption = self.client.encryption();
        let own = self.user_id.clone();
        let mut changes = select_all([
            boxed(
                futures_util::stream::iter(encryption.devices_stream().await.ok())
                    .flatten()
                    .filter_map(move |updates| {
                        // The SDK omits removed devices from these maps.
                        let affects_own = updates.new.contains_key(&own)
                            || updates.changed.contains_key(&own)
                            || (updates.new.is_empty() && updates.changed.is_empty());
                        async move { affects_own.then_some(true) }
                    }),
            ),
            boxed(self.device_trust_changes().await.map(|_| true)),
            boxed(self.identity_missing.subscribe().map(|_| true)),
            boxed(changes(self.devices_changed.subscribe()).map(|_| false)),
        ]);

        let mut snapshot = DeviceList {
            devices: self.device_descriptions.lock().unwrap().clone(),
            ..Default::default()
        };
        clear_device_trust(&mut snapshot.devices);
        emitter.snap(&snapshot);
        let mut unresolved_wait = RETRY;
        loop {
            let change = tokio::select! {
                biased;
                change = changes.next() => change,
                result = self.devices() => {
                    self.publish_devices(emitter, &mut snapshot, result);
                    let failed = snapshot.status == DeviceListStatus::Error
                        || snapshot.devices.iter().any(|device| {
                            device.verification_error || device.has_keys.is_none()
                        });
                    // Keys the SDK has not taken in yet settle with its next
                    // key query, which wakes this loop; a conflict it keeps
                    // may last, so it is looked at again less and less often.
                    let unresolved = snapshot.devices.iter().any(|device| {
                        device.has_keys == Some(true) && device.verified.is_none()
                    });
                    let wait = if failed {
                        Some(RETRY)
                    } else if unresolved {
                        let wait = unresolved_wait;
                        unresolved_wait = (unresolved_wait * 2).min(UNRESOLVED_LONGEST);
                        Some(wait)
                    } else {
                        unresolved_wait = RETRY;
                        None
                    };
                    tokio::select! {
                        change = changes.next() => change,
                        () = sleep(wait.unwrap_or_default()), if wait.is_some() => Some(false),
                    }
                }
            };
            match change {
                None => return Ok(()),
                Some(true) if snapshot.status != DeviceListStatus::Checking => {
                    snapshot.status = DeviceListStatus::Checking;
                    clear_device_trust(&mut snapshot.devices);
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
                let mut descriptions = self.device_descriptions.lock().unwrap();
                descriptions.clone_from(&updated);
                clear_device_trust(&mut descriptions);
                DeviceList {
                    devices: updated,
                    status: DeviceListStatus::Ready,
                }
            }
            Err(error) => {
                tracing::debug!(%error.message, "could not list the devices");
                let mut devices = snapshot.devices.clone();
                clear_device_trust(&mut devices);
                DeviceList {
                    devices,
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
            Ok(response) => serde_json::from_str::<Value>(response.metadata.json().get())
                .ok()
                .and_then(|metadata| provider(&metadata)),
            Err(error) => {
                if !error.is_endpoint_not_implemented() {
                    tracing::debug!(%error, "could not ask for the account management metadata");
                    return AccountManagement {
                        unreachable: true,
                        ..Default::default()
                    };
                }
                None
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

fn clear_device_trust(devices: &mut [Device]) {
    for device in devices {
        device.has_keys = None;
        device.verified = None;
        device.verification_error = false;
    }
}

/// How soon a failed read of the list or its keys is tried again, and the
/// first wait while a row's keys are unresolved.
const RETRY: Duration = Duration::from_secs(5);
/// The longest wait while a row's keys stay unresolved.
const UNRESOLVED_LONGEST: Duration = Duration::from_secs(300);

/// What the homeserver served of the account's keys in one completed key
/// query: each device's Ed25519 key (`None` for a device served without
/// one), and the identity's master and self-signing keys, unpadded base64.
#[derive(Debug, Default)]
struct ServedKeys {
    devices: std::collections::HashMap<String, Option<String>>,
    master: Option<String>,
    self_signing: Option<String>,
}

impl ServedKeys {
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
        Self {
            devices: response
                .device_keys
                .get(user_id)
                .into_iter()
                .flatten()
                .map(|(device_id, keys)| {
                    let ed25519 = json(keys)["keys"][format!("ed25519:{device_id}")]
                        .as_str()
                        .map(ToOwned::to_owned);
                    (device_id.to_string(), ed25519)
                })
                .collect(),
            master: response
                .master_keys
                .get(user_id)
                .and_then(|key| only_key(&json(key))),
            self_signing: response
                .self_signing_keys
                .get(user_id)
                .and_then(|key| only_key(&json(key))),
        }
    }
}

/// A device as the SDK stores it.
#[derive(Debug)]
struct StoredDevice {
    ed25519: Option<String>,
    /// Signed by the self-signing key of the identity the SDK stores.
    signed: bool,
}

/// The account's identity as the SDK stores it.
#[derive(Debug)]
struct StoredIdentity {
    master: Option<String>,
    self_signing: Option<String>,
}

/// A row's keys and trust, and whether reading them failed.
#[derive(Debug, PartialEq, Eq)]
struct RowTrust {
    has_keys: Option<bool>,
    verified: Option<bool>,
    error: bool,
}

/// A row's trust from what the homeserver serves now (`None`: the query
/// failed) and what the SDK stores (`Err`: the store could not be read).
/// Verified only when the stored device and identity are the ones served:
/// the same Ed25519 key, master key and self-signing key. A device the SDK
/// has not taken in, or keeps other keys of than those served (it refuses
/// a changed Ed25519 key under the same ID), is unresolved, never verified.
fn row_trust(
    device_id: &str,
    served: Option<&ServedKeys>,
    stored: std::result::Result<&Option<StoredDevice>, ()>,
    identity: std::result::Result<&Option<StoredIdentity>, ()>,
    identity_missing: bool,
) -> RowTrust {
    let unresolved = |has_keys| RowTrust {
        has_keys,
        verified: None,
        error: false,
    };
    let Some(served) = served else {
        let has_keys = matches!(stored, Ok(Some(_))).then_some(true);
        return RowTrust {
            has_keys,
            verified: None,
            error: true,
        };
    };
    let served_device = served.devices.get(device_id);
    let (Ok(stored), Ok(identity)) = (stored, identity) else {
        return RowTrust {
            has_keys: Some(served_device.is_some()),
            verified: None,
            error: true,
        };
    };
    let (served_key, stored) = match (served_device, stored) {
        // Served without keys and stored without them: it takes no part
        // in encryption.
        (None, None) => {
            return RowTrust {
                has_keys: Some(false),
                verified: Some(false),
                error: false,
            };
        }
        // The SDK still holds keys the homeserver no longer serves.
        (None, Some(_)) => return unresolved(None),
        // Keys the SDK has not taken in yet.
        (Some(_), None) => return unresolved(Some(true)),
        (Some(served_key), Some(stored)) => (served_key, stored),
    };
    if served_key.is_none() || *served_key != stored.ed25519 {
        return unresolved(Some(true));
    }
    let verified = if identity_missing {
        // A server-confirmed missing identity contradicts a signature that
        // still validates against the store.
        (!stored.signed).then_some(false)
    } else {
        match identity {
            Some(identity)
                if identity.master.is_some()
                    && identity.master == served.master
                    && identity.self_signing == served.self_signing =>
            {
                Some(stored.signed)
            }
            // The homeserver serves no identity, and the SDK holds none.
            None if served.master.is_none() => Some(false),
            // An identity the SDK has not taken in, or kept over the one
            // served.
            _ => None,
        }
    };
    RowTrust {
        has_keys: Some(true),
        verified,
        error: false,
    }
}

/// The account management of the identity provider the homeserver names:
/// the address of its pages and the actions it says they take.
struct Provider {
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
        Device, RowTrust, ServedKeys, StoredDevice, StoredIdentity, clear_device_trust, provider,
        require_listed, row_trust,
    };

    fn served(devices: &[(&str, Option<&str>)], master: &str, self_signing: &str) -> ServedKeys {
        ServedKeys {
            devices: devices
                .iter()
                .map(|(id, key)| ((*id).to_owned(), key.map(ToOwned::to_owned)))
                .collect(),
            master: Some(master.to_owned()),
            self_signing: Some(self_signing.to_owned()),
        }
    }

    fn stored(key: &str, signed: bool) -> Option<StoredDevice> {
        Some(StoredDevice {
            ed25519: Some(key.to_owned()),
            signed,
        })
    }

    fn identity(master: &str, self_signing: &str) -> Option<StoredIdentity> {
        Some(StoredIdentity {
            master: Some(master.to_owned()),
            self_signing: Some(self_signing.to_owned()),
        })
    }

    fn trust(has_keys: Option<bool>, verified: Option<bool>, error: bool) -> RowTrust {
        RowTrust {
            has_keys,
            verified,
            error,
        }
    }

    #[test]
    fn a_row_is_verified_only_by_the_keys_served_now() {
        let now = served(&[("PHONE", Some("phone-a"))], "master-a", "ssk-a");
        let signed = stored("phone-a", true);
        let a = identity("master-a", "ssk-a");
        assert_eq!(
            row_trust("PHONE", Some(&now), Ok(&signed), Ok(&a), false),
            trust(Some(true), Some(true), false)
        );
        assert_eq!(
            row_trust(
                "PHONE",
                Some(&now),
                Ok(&stored("phone-a", false)),
                Ok(&a),
                false
            ),
            trust(Some(true), Some(false), false)
        );
        // The ID used again with new keys after a reset, the SDK's key query
        // still to come: the stored badge is not shown.
        let reused = served(&[("PHONE", Some("phone-b"))], "master-b", "ssk-b");
        assert_eq!(
            row_trust("PHONE", Some(&reused), Ok(&signed), Ok(&a), false),
            trust(Some(true), None, false)
        );
        // The same device, the identity replaced or its self-signing key
        // alone.
        for replaced in [
            served(&[("PHONE", Some("phone-a"))], "master-b", "ssk-b"),
            served(&[("PHONE", Some("phone-a"))], "master-a", "ssk-b"),
        ] {
            assert_eq!(
                row_trust("PHONE", Some(&replaced), Ok(&signed), Ok(&a), false),
                trust(Some(true), None, false)
            );
        }
        // A changed key the SDK refused, under an identity it took in.
        let b = identity("master-b", "ssk-b");
        assert_eq!(
            row_trust("PHONE", Some(&reused), Ok(&signed), Ok(&b), false),
            trust(Some(true), None, false)
        );
        // Served, not stored yet; stored, no longer served; served without
        // an Ed25519 key.
        assert_eq!(
            row_trust("PHONE", Some(&now), Ok(&None), Ok(&a), false),
            trust(Some(true), None, false)
        );
        let gone = served(&[], "master-a", "ssk-a");
        assert_eq!(
            row_trust("PHONE", Some(&gone), Ok(&signed), Ok(&a), false),
            trust(None, None, false)
        );
        let keyless = served(&[("PHONE", None)], "master-a", "ssk-a");
        assert_eq!(
            row_trust("PHONE", Some(&keyless), Ok(&signed), Ok(&a), false),
            trust(Some(true), None, false)
        );
        // No keys anywhere: it cannot be verified.
        assert_eq!(
            row_trust("PHONE", Some(&gone), Ok(&None), Ok(&a), false),
            trust(Some(false), Some(false), false)
        );
    }

    #[test]
    fn a_row_without_a_current_answer_is_never_verified() {
        let signed = stored("phone-a", true);
        let a = identity("master-a", "ssk-a");
        assert_eq!(
            row_trust("PHONE", None, Ok(&signed), Ok(&a), false),
            trust(Some(true), None, true)
        );
        let now = served(&[("PHONE", Some("phone-a"))], "master-a", "ssk-a");
        assert_eq!(
            row_trust("PHONE", Some(&now), Err(()), Ok(&a), false),
            trust(Some(true), None, true)
        );
        assert_eq!(
            row_trust("PHONE", Some(&now), Ok(&signed), Err(()), false),
            trust(Some(true), None, true)
        );
        // No identity: served none and stored none says unverified; one
        // the SDK has not taken in yet says nothing.
        let none = ServedKeys {
            self_signing: None,
            master: None,
            ..served(&[("PHONE", Some("phone-a"))], "", "")
        };
        assert_eq!(
            row_trust("PHONE", Some(&none), Ok(&signed), Ok(&None), false),
            trust(Some(true), Some(false), false)
        );
        assert_eq!(
            row_trust("PHONE", Some(&now), Ok(&signed), Ok(&None), false),
            trust(Some(true), None, false)
        );
        assert_eq!(
            row_trust("PHONE", Some(&now), Ok(&signed), Ok(&a), true),
            trust(Some(true), None, false)
        );
    }

    #[test]
    fn a_stale_list_retains_descriptions_without_obsolete_proof() {
        let mut devices = [Device {
            device_id: "DEVICE".into(),
            display_name: Some("Phone".into()),
            last_seen_ts: None,
            last_seen_ip: None,
            current: false,
            has_keys: Some(true),
            verified: Some(true),
            verification_error: false,
        }];
        clear_device_trust(&mut devices);
        assert_eq!(devices[0].display_name.as_deref(), Some("Phone"));
        assert_eq!(devices[0].has_keys, None);
        assert_eq!(devices[0].verified, None);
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
