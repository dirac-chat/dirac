use tauri::{AppHandle, command, Runtime};

use crate::models::*;
use crate::Result;
use crate::ShareTargetExt;

#[command]
pub(crate) async fn ping<R: Runtime>(
    app: AppHandle<R>,
    payload: PingRequest,
) -> Result<PingResponse> {
    app.sharetarget().ping(payload)
}

#[command]
pub(crate) async fn pop_share_queue<R: Runtime>(
    app: AppHandle<R>,
) -> Result<ShareQueueResponse> {
    app.sharetarget().pop_share_queue()
}

#[command]
pub(crate) async fn copy_share<R: Runtime>(
    app: AppHandle<R>,
    payload: CopyShareRequest,
) -> Result<CopyShareResponse> {
    app.sharetarget().copy_share(payload)
}
