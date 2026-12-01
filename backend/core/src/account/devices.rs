//! The devices the account is logged in on.

use dirac_protocol::devices::{DeleteDevicesParams, Device, RenameDeviceParams};
use futures_util::{
    StreamExt,
    stream::{self, select_all},
};
use matrix_sdk::ruma::{OwnedDeviceId, api::client::device::delete_devices};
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
