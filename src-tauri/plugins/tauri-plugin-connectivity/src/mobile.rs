use serde::de::DeserializeOwned;
use tauri::{
    plugin::{PluginApi, PluginHandle},
    AppHandle, Runtime,
};

use crate::models::*;

/// Access to the connectivity APIs.
pub struct Connectivity<R: Runtime>(PluginHandle<R>);

/// Connectivity methods. Note that `registerListener` (used by the JS
/// `addPluginListener`) is handled by Tauri itself, not here.
impl<R: Runtime> Connectivity<R> {
    /// Whether the device's current default network is metered. Reports
    /// `metered: true` when there is no network at all.
    pub fn is_metered(&self) -> crate::Result<MeteredResponse> {
        self.0
            .run_mobile_plugin("isMetered", ())
            .map_err(Into::into)
    }
}

/// Initialize the Kotlin class attached to this plugin.
pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    _api: PluginApi<R, C>,
) -> crate::Result<Connectivity<R>> {
    let handle = _api.register_android_plugin("app.tauri.connectivity", "ConnectivityPlugin")?;

    Ok(Connectivity(handle))
}
