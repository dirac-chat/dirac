//! Media the account sends, and media a host serves by URL.

use dirac_protocol::{
    BackendError,
    media::{UploadParams, Uploaded},
};
use matrix_sdk::{media::MediaRequestParameters, reqwest::Method};

use super::Active;
use crate::error::{Context, Result};

impl Active {
    pub(super) async fn upload(&self, params: UploadParams, data: Vec<u8>) -> Result<Uploaded> {
        let mime_type = params
            .mime_type
            .parse()
            .unwrap_or(mime::APPLICATION_OCTET_STREAM);
        if data.is_empty() {
            return self.upload_empty(&mime_type).await;
        }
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

impl Active {
    /// Uploads an empty file. The SDK's request carries no length when the
    /// body is empty, which Synapse refuses ("Request must specify a
    /// Content-Length"); this one states it.
    async fn upload_empty(&self, mime_type: &mime::Mime) -> Result<Uploaded> {
        let answer = self
            .send_raw(
                Method::POST,
                "/_matrix/media/v3/upload",
                None,
                Some((mime_type.as_ref(), Vec::new())),
            )
            .await?;
        let url = answer
            .get("content_uri")
            .and_then(|uri| uri.as_str())
            .ok_or_else(|| BackendError::internal("the homeserver gave the upload no address"))?;
        Ok(Uploaded {
            url: url.to_owned(),
        })
    }

    /// The content of a piece of media, from the account's media cache or
    /// the homeserver, decrypted when its source is encrypted. Hosts that
    /// serve media by URL (the desktop and mobile apps) answer with this.
    pub(super) async fn media_content(&self, request: &MediaRequestParameters) -> Result<Vec<u8>> {
        self.client
            .media()
            .get_media_content(request, true)
            .await
            .context("fetching media")
    }
}
