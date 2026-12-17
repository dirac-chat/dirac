//! Media the account sends, and media a host serves by URL.

use dirac_protocol::{
    BackendError,
    media::{UploadParams, Uploaded},
};
use eyeball::SharedObservable;
use matrix_sdk::{
    TransmissionProgress,
    media::{MediaFormat, MediaRequestParameters},
    reqwest::Method,
    ruma::{OwnedMxcUri, events::room::MediaSource},
};

use super::Active;
use crate::error::{Context, Result};

impl Active {
    /// Uploads a file, telling `progress` how much of it went.
    pub(super) async fn upload(
        &self,
        params: UploadParams,
        data: Vec<u8>,
        progress: SharedObservable<TransmissionProgress>,
    ) -> Result<Uploaded> {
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
            .with_send_progress_observable(progress)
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
    /// Asked for again when the connection drops before the answer
    /// ([`crate::error::RESENDS`]).
    pub(super) async fn media_content(&self, request: &MediaRequestParameters) -> Result<Vec<u8>> {
        let _waiting = self.waiting_for_media();
        if let MediaSource::Plain(uri) = &request.source
            && let Some(media_id) = local_media_id(uri.as_str())
        {
            return Ok(self.local_media(media_id).await?.0);
        }
        #[cfg(not(target_family = "wasm"))]
        if let Some(thumbnail) = self.made_thumbnail(request).await {
            return Ok(thumbnail);
        }
        let request = &as_served(request);
        #[cfg(not(target_family = "wasm"))]
        if let Some(body) = self.prefetched(request).await? {
            return Ok(body);
        }
        let mut resends = crate::error::RESENDS.iter();
        loop {
            match self.client.media().get_media_content(request, true).await {
                Err(error) if crate::error::dropped_sdk(&error) => match resends.next() {
                    Some(pause) => matrix_sdk::sleep::sleep(*pause).await,
                    None => return Err(error).context("fetching media"),
                },
                answer => return answer.context("fetching media"),
            }
        }
    }

    /// What this device keeps for `request`, from the pre-fetch or the
    /// account's media cache, never from the homeserver: `None` when it
    /// keeps nothing.
    pub(super) async fn kept_media(
        &self,
        request: &MediaRequestParameters,
    ) -> Result<Option<Vec<u8>>> {
        #[cfg(not(target_family = "wasm"))]
        if let Some(thumbnail) = self.kept_made_thumbnail(request).await {
            return Ok(Some(thumbnail));
        }
        let request = &as_served(request);
        #[cfg(not(target_family = "wasm"))]
        if let Some(body) = self.prefetched(request).await? {
            return Ok(Some(body));
        }
        self.client
            .media()
            .get_cached_media_content(request)
            .await
            .map_err(|e| BackendError::internal(format!("reading the media cache: {e}")))
    }

    /// A file the send queue holds for a local echo, by the media ID of its
    /// local address, with its media type when the echo says it. Never asks
    /// the homeserver, which has no such file; a thumbnail of it is the file
    /// itself.
    pub(super) async fn local_media(&self, media_id: &str) -> Result<(Vec<u8>, Option<String>)> {
        let uri = format!("mxc://{LOCAL_SERVER}/{media_id}");
        let request = MediaRequestParameters {
            source: MediaSource::Plain(OwnedMxcUri::from(uri.clone())),
            format: MediaFormat::File,
        };
        let data = self
            .client
            .media_store()
            .lock()
            .await
            .map_err(|e| BackendError::internal(format!("opening the media store: {e}")))?
            .get_media_content(&request)
            .await
            .map_err(|e| BackendError::internal(format!("reading a queued file: {e}")))?
            .ok_or_else(|| BackendError::not_found("no such queued file"))?;
        Ok((data, self.timelines.local_media_type(&uri)))
    }
}

/// The requests for media the user waits on that are under way, by when
/// each began (`Active::media_waiting`).
#[derive(Debug, Default)]
pub(crate) struct PageWaits {
    open: std::collections::BTreeMap<u64, matrix_sdk::ruma::time::Instant>,
    next: u64,
}

impl PageWaits {
    /// How long the newest request open now has been under way: `None`
    /// when none is.
    #[cfg(not(target_family = "wasm"))]
    pub(crate) fn youngest(&self) -> Option<std::time::Duration> {
        self.open.values().map(|began| began.elapsed()).min()
    }
}

/// A request for media the user waits on, under way (`Active::media_waiting`).
pub(super) struct WaitingForMedia<'a> {
    waits: &'a tokio::sync::watch::Sender<PageWaits>,
    id: u64,
}

impl Drop for WaitingForMedia<'_> {
    fn drop(&mut self) {
        self.waits.send_modify(|waits| {
            waits.open.remove(&self.id);
        });
    }
}

impl Active {
    /// Notes a request for media the user waits on until the guard goes.
    pub(super) fn waiting_for_media(&self) -> WaitingForMedia<'_> {
        let mut id = 0;
        self.media_waiting.send_modify(|waits| {
            id = waits.next;
            waits.next += 1;
            waits
                .open
                .insert(id, matrix_sdk::ruma::time::Instant::now());
        });
        WaitingForMedia {
            waits: &self.media_waiting,
            id,
        }
    }
}

/// The server name of the addresses the send queue gives files that are not
/// uploaded yet.
const LOCAL_SERVER: &str = "send-queue.localhost";

/// The media ID of an address the send queue gave a file it holds.
pub(crate) fn local_media_id(uri: &str) -> Option<&str> {
    uri.strip_prefix("mxc://")?
        .strip_prefix(LOCAL_SERVER)?
        .strip_prefix('/')
        .filter(|id| !id.is_empty() && !id.contains('/'))
}

/// The request as it is answered: a thumbnail of an encrypted file, which
/// its homeserver cannot make, is the file itself, so it is asked for as the
/// file, fetched once and cached once for the timeline, the viewer and a
/// download alike.
pub(super) fn as_served(request: &MediaRequestParameters) -> MediaRequestParameters {
    match (&request.source, &request.format) {
        (MediaSource::Encrypted(_), MediaFormat::Thumbnail(_)) => MediaRequestParameters {
            source: request.source.clone(),
            format: MediaFormat::File,
        },
        _ => request.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_thumbnail_of_an_encrypted_file_is_asked_for_as_the_file() {
        use matrix_sdk::{
            media::MediaThumbnailSettings,
            ruma::{events::room::EncryptedFile, mxc_uri, uint},
        };
        let thumbnail =
            || MediaFormat::Thumbnail(MediaThumbnailSettings::new(uint!(600), uint!(800)));
        let plain = MediaRequestParameters {
            source: MediaSource::Plain(mxc_uri!("mxc://example.org/plain").to_owned()),
            format: thumbnail(),
        };
        assert!(matches!(
            as_served(&plain).format,
            MediaFormat::Thumbnail(_)
        ));
        let file: EncryptedFile = serde_json::from_value(serde_json::json!({
            "url": "mxc://example.org/sealed",
            "key": {
                "kty": "oct", "key_ops": ["encrypt", "decrypt"], "alg": "A256CTR",
                "k": "qcHVMSgYg-71CauWBezXI5qkaRb0LuIy-Wx5kIaHMIA", "ext": true
            },
            "iv": "X85+XgHN+HEAAAAAAAAAAA",
            "hashes": { "sha256": "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU" },
            "v": "v2"
        }))
        .unwrap();
        let encrypted = MediaRequestParameters {
            source: MediaSource::Encrypted(Box::new(file)),
            format: thumbnail(),
        };
        let served = as_served(&encrypted);
        assert!(matches!(served.format, MediaFormat::File));
        assert!(
            matches!(&served.source, MediaSource::Encrypted(f) if f.url.as_str() == "mxc://example.org/sealed")
        );
        assert!(matches!(as_served(&served).format, MediaFormat::File));
    }

    #[test]
    fn only_the_send_queue_s_addresses_are_local() {
        assert_eq!(
            local_media_id("mxc://send-queue.localhost/abc123"),
            Some("abc123")
        );
        assert_eq!(local_media_id("mxc://example.org/abc123"), None);
        assert_eq!(
            local_media_id("mxc://send-queue.localhost.example.org/a"),
            None
        );
        assert_eq!(local_media_id("mxc://send-queue.localhost/"), None);
        assert_eq!(local_media_id("mxc://send-queue.localhost/a/b"), None);
    }
}
