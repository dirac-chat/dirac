use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

use crate::models::*;

pub fn init<R: Runtime, C: DeserializeOwned>(
  app: &AppHandle<R>,
  _api: PluginApi<R, C>,
) -> crate::Result<ShareTarget<R>> {
  Ok(ShareTarget(app.clone()))
}

/// Access to the sharetarget APIs.
pub struct ShareTarget<R: Runtime>(AppHandle<R>);

impl<R: Runtime> ShareTarget<R> {
  pub fn ping(&self, payload: PingRequest) -> crate::Result<PingResponse> {
    Ok(PingResponse {
      value: payload.value,
    })
  }

  /// Desktop OSes have no Android share sheet, so the queue is always empty.
  pub fn pop_share_queue(&self) -> crate::Result<ShareQueueResponse> {
    Ok(ShareQueueResponse::default())
  }

  /// No share ever arrives here, so there is nothing to copy.
  pub fn copy_share(&self, _payload: CopyShareRequest) -> crate::Result<CopyShareResponse> {
    Err(std::io::Error::new(std::io::ErrorKind::NotFound, "no such shared file").into())
  }
}
