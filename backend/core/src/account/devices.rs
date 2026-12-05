//! The devices the account is logged in on.

use dirac_protocol::devices::{
    AccountManagement, AccountManagementParams, DeleteDevicesParams, Device, RenameDeviceParams,
};
use futures_util::{
    StreamExt,
    stream::{self, select_all},
};
use matrix_sdk::{
    authentication::oauth::error::OAuthDiscoveryError,
    ruma::{
        DeviceId, OwnedDeviceId,
        api::client::{
            device::delete_devices,
            discovery::get_authorization_server_metadata::v1::{
                AccountManagementActionData, AuthorizationServerMetadata, DeviceDeleteData,
            },
        },
    },
};
use tokio::sync::broadcast::{self, error::RecvError};

use super::{Active, uia::Refusal};
use crate::{
    conn::{Asker, Emitter},
    error::{Context, Result},
    util::{KeyedDiffer, boxed},
};

impl Active {
    /// The homeserver's list of devices, with what this device knows of
    /// each one's keys.
    async fn devices(&self) -> Result<Vec<Device>> {
        let listed = self
            .client
            .devices()
            .await
            .context("listing the devices")?
            .devices;
        let keys = self
            .client
            .encryption()
            .get_user_devices(&self.user_id)
            .await
            .ok();
        let current = self.client.device_id();

        Ok(listed
            .into_iter()
            .map(|device| {
                let keys = keys.as_ref().and_then(|keys| keys.get(&device.device_id));
                let verified = keys
                    .as_ref()
                    .is_some_and(|keys| keys.is_cross_signed_by_owner());
                Device {
                    current: current == Some(&*device.device_id),
                    device_id: device.device_id.to_string(),
                    display_name: device.display_name,
                    last_seen_ts: device.last_seen_ts.map(|ts| u64::from(ts.0)),
                    last_seen_ip: device.last_seen_ip,
                    has_keys: keys.is_some(),
                    verified,
                }
            })
            .collect())
    }

    pub(super) async fn devices_stream(&self, emitter: &Emitter) -> Result<()> {
        let keyed = |devices: &[Device]| {
            devices
                .iter()
                .map(|d| (d.device_id.clone(), d.clone()))
                .collect::<Vec<_>>()
        };
        // The list is read again when a device's keys change (a login, a
        // logout, a verification), when this device's own standing changes,
        // and when a command here changed something.
        let mut changes = select_all([
            boxed(
                self.client
                    .encryption()
                    .devices_stream()
                    .await
                    .context("watching devices")?
                    .map(|_| ()),
            ),
            boxed(self.client.encryption().verification_state().map(|_| ())),
            boxed(changes(self.devices_changed.subscribe())),
        ]);

        let devices = self.devices().await?;
        let mut differ = KeyedDiffer::new();
        differ.reset(keyed(&devices));
        emitter.snap(&devices);
        while changes.next().await.is_some() {
            match self.devices().await {
                Ok(devices) => emitter.diff(&differ.update(keyed(&devices))),
                Err(error) => tracing::debug!(%error.message, "could not list the devices"),
            }
        }
        Ok(())
    }

    /// The pages of the account's identity provider for its devices and for
    /// removing each one asked for, from the homeserver's metadata, read
    /// anew. None when the homeserver has none, or none that validates.
    pub(super) async fn account_management(
        &self,
        params: AccountManagementParams,
    ) -> AccountManagement {
        let metadata = match self.client.oauth().server_metadata().await {
            Ok(metadata) => metadata,
            Err(OAuthDiscoveryError::NotSupported) => return AccountManagement::default(),
            Err(error) => {
                tracing::debug!(%error, "no account management metadata");
                return AccountManagement::default();
            }
        };
        let Some(devices) = management_url(&metadata, None) else {
            return AccountManagement::default();
        };
        let remove = params
            .device_ids
            .into_iter()
            .filter_map(|device_id| {
                let url = management_url(&metadata, Some(<&DeviceId>::from(device_id.as_str())))?;
                Some((device_id, url.into()))
            })
            .collect();
        AccountManagement {
            devices: Some(devices.into()),
            remove,
        }
    }

    pub(super) async fn rename_device(&self, params: RenameDeviceParams) -> Result<()> {
        let device_id = OwnedDeviceId::from(params.device_id);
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

/// The address of the identity provider's page for the account's devices,
/// or for removing `device`: the account management address the metadata
/// gives, or else the issuer's own, with the action the provider supports
/// in its stable or unstable name. Only an `https` address of the issuer's
/// origin is given.
fn management_url(
    metadata: &AuthorizationServerMetadata,
    device: Option<&DeviceId>,
) -> Option<url::Url> {
    let mut metadata = metadata.clone();
    let base = metadata
        .account_management_uri
        .get_or_insert_with(|| metadata.issuer.clone());
    if base.scheme() != "https" || base.origin() != metadata.issuer.origin() {
        tracing::warn!(%base, "the account management address is not the issuer's");
        return None;
    }
    let action = match device {
        Some(device) => AccountManagementActionData::DeviceDelete(DeviceDeleteData::new(device)),
        None => AccountManagementActionData::DevicesList,
    };
    metadata.account_management_url_with_action(action)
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
    use matrix_sdk::ruma::device_id;
    use serde_json::{Value, json};

    use super::*;

    fn metadata(changes: Value) -> AuthorizationServerMetadata {
        let mut value = json!({
            "issuer": "https://auth.example.org/",
            "authorization_endpoint": "https://auth.example.org/authorize",
            "token_endpoint": "https://auth.example.org/token",
            "revocation_endpoint": "https://auth.example.org/revoke",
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
            value[key] = change.clone();
        }
        serde_json::from_value(value).unwrap()
    }

    fn url(metadata: &AuthorizationServerMetadata, device: Option<&DeviceId>) -> Option<String> {
        management_url(metadata, device).map(String::from)
    }

    #[test]
    fn the_pages_carry_the_action_and_the_device() {
        let stable = metadata(json!({}));
        assert_eq!(
            url(&stable, None).as_deref(),
            Some("https://auth.example.org/account/?action=org.matrix.devices_list")
        );
        assert_eq!(
            url(&stable, Some(device_id!("PHONE+1"))).as_deref(),
            Some(
                "https://auth.example.org/account/?action=org.matrix.device_delete\
                 &device_id=PHONE%2B1"
            )
        );
        // A provider that names only the unstable actions gets those.
        let unstable = metadata(json!({
            "account_management_actions_supported": ["org.matrix.sessions_list", "org.matrix.session_end"],
        }));
        assert_eq!(
            url(&unstable, None).as_deref(),
            Some("https://auth.example.org/account/?action=org.matrix.sessions_list")
        );
        assert_eq!(
            url(&unstable, Some(device_id!("PHONE"))).as_deref(),
            Some("https://auth.example.org/account/?action=org.matrix.session_end&device_id=PHONE")
        );
        // An address that has a query of its own keeps it.
        let query = metadata(
            json!({ "account_management_uri": "https://auth.example.org/account?lang=en" }),
        );
        assert_eq!(
            url(&query, None).as_deref(),
            Some("https://auth.example.org/account?lang=en&action=org.matrix.devices_list")
        );
    }

    #[test]
    fn without_an_account_page_the_issuer_is_opened() {
        let mut issuer = metadata(json!({}));
        issuer.account_management_uri = None;
        assert_eq!(
            url(&issuer, None).as_deref(),
            Some("https://auth.example.org/?action=org.matrix.devices_list")
        );
    }

    #[test]
    fn only_an_https_page_of_the_issuer_is_opened() {
        for elsewhere in [
            "http://auth.example.org/account/",
            "https://phish.example.net/account/",
            "https://auth.example.org:8443/account/",
            "javascript:alert(1)",
        ] {
            let other = metadata(json!({ "account_management_uri": elsewhere }));
            assert_eq!(url(&other, None), None, "{elsewhere}");
            assert_eq!(url(&other, Some(device_id!("PHONE"))), None, "{elsewhere}");
        }
    }
}
