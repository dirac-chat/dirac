use tauri::{command, AppHandle, Runtime};

use crate::models::*;
use crate::ConnectivityExt;
use crate::Result;

#[command]
pub(crate) async fn is_metered<R: Runtime>(app: AppHandle<R>) -> Result<MeteredResponse> {
    app.connectivity().is_metered()
}
