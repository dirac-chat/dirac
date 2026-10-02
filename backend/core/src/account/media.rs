//! Media the account sends.

use dirac_protocol::media::{UploadParams, Uploaded};

use super::Active;
use crate::error::{Context, Result};

impl Active {
    pub(super) async fn upload(&self, params: UploadParams, data: Vec<u8>) -> Result<Uploaded> {
        let mime_type = params
            .mime_type
            .parse()
            .unwrap_or(mime::APPLICATION_OCTET_STREAM);
        let response = self
            .client
            .media()
            .upload(&mime_type, data, None)
            .await
            .context("uploading")?;
        Ok(Uploaded {
            url: response.content_uri.to_string(),
        })
    }
}
