//! The devices the account is logged in on.

use dirac_protocol::devices::{
    AccountManagement, AccountManagementParams, DeleteDevicesParams, Device, RenameDeviceParams,
};
use futures_util::{
    StreamExt,
    stream::{self, select_all},
};
use matrix_sdk::ruma::{
    OwnedDeviceId,
    api::client::{
        device::delete_devices,
        discovery::get_authorization_server_metadata::{self, v1::AuthorizationServerMetadata},
    },
};
use serde_json::Value;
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
    /// anew. None when the homeserver has none or none that validates, and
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
                let status = error
                    .as_client_api_error()
                    .map(|error| error.status_code.as_u16());
                let refused =
                    status.is_some_and(|status| (400..500).contains(&status) && status != 429);
                if !refused && !error.is_endpoint_not_implemented() {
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
        let remove = params
            .device_ids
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

    use super::provider;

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
