use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

use crate::models::*;

pub fn init<R: Runtime, C: DeserializeOwned>(
  app: &AppHandle<R>,
  _api: PluginApi<R, C>,
) -> crate::Result<Connectivity<R>> {
  Ok(Connectivity(app.clone()))
}

/// Access to the connectivity APIs.
pub struct Connectivity<R: Runtime>(AppHandle<R>);

impl<R: Runtime> Connectivity<R> {
  /// Desktop OSes have no per-network metered flag we care about (and dirac
  /// only registers this plugin on Android anyway), so report "unmetered".
  /// No `metered-changed` events are ever emitted on desktop.
  pub fn is_metered(&self) -> crate::Result<MeteredResponse> {
    Ok(MeteredResponse { metered: false })
  }
}
