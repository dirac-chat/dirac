//! Downloads of a whole file, a part at a time, for a native host that
//! writes them to disk: the file never sits in memory whole, decrypted or not.

use aes::{
    Aes256,
    cipher::{KeyIvInit, StreamCipher},
};
use dirac_protocol::{BackendError, ErrorCode, MatrixErrorInfo};
use matrix_sdk::{
    encryption::MediaEncryptionInfo,
    media::{MediaFormat, MediaRequestParameters},
    reqwest::{Response, StatusCode},
    ruma::{
        MxcUri,
        api::{Metadata, client::authenticated_media::get_content},
        events::room::{
            EncryptedFileHash, EncryptedFileHashAlgorithm, EncryptedFileInfo, MediaSource,
        },
    },
};
use sha2::{Digest, Sha256};

use super::Active;
use crate::error::{Context, Result};

type Aes256Ctr = ctr::Ctr128BE<Aes256>;

/// A file being downloaded, handed out a part at a time by
/// [`MediaDownload::next_part`]. An encrypted file comes decrypted, and its
/// last part only once its hash matched.
pub struct MediaDownload {
    total: Option<u64>,
    from: From,
    decrypt: Option<Decrypt>,
}

enum From {
    /// The file was in the account's media cache, already decrypted.
    Cached(Option<Vec<u8>>),
    Homeserver(Response),
}

/// The state of the decryption of an attachment (AES-256-CTR), and the hash
/// of the ciphertext read so far.
pub(crate) struct Decrypt {
    aes: Aes256Ctr,
    sha: Sha256,
    expected: Vec<u8>,
}

impl Decrypt {
    pub(crate) fn new(info: MediaEncryptionInfo) -> Result<Self> {
        let EncryptedFileInfo::V2(keys) = info.encryption_info else {
            return Err(BackendError::bad_request(
                "unknown version of an encrypted attachment",
            ));
        };
        let Some(EncryptedFileHash::Sha256(expected)) =
            info.hashes.get(&EncryptedFileHashAlgorithm::Sha256)
        else {
            return Err(BackendError::bad_request(
                "the encrypted attachment has no hash",
            ));
        };
        let aes = Aes256Ctr::new_from_slices(keys.k.as_inner(), keys.iv.as_inner())
            .map_err(|_| BackendError::bad_request("the attachment's key or IV is malformed"))?;
        Ok(Self {
            aes,
            sha: Sha256::default(),
            expected: expected.as_inner().to_vec(),
        })
    }

    /// Decrypts the next part of the ciphertext in place.
    pub(crate) fn part(&mut self, part: &mut [u8]) {
        self.sha.update(&*part);
        self.aes.apply_keystream(part);
    }

    /// Whether the ciphertext read was the one the event names.
    pub(crate) fn finish(&mut self) -> Result<()> {
        if self.sha.finalize_reset().as_slice() == self.expected.as_slice() {
            Ok(())
        } else {
            Err(BackendError::new(
                ErrorCode::Internal,
                "the file does not match its hash: it was changed or damaged",
            ))
        }
    }
}

impl MediaDownload {
    /// The size of the file, when the homeserver says.
    pub fn total(&self) -> Option<u64> {
        self.total
    }

    /// The next part of the file, or `None` once it is complete (and, for an
    /// encrypted file, its hash matched). A part is never empty.
    pub async fn next_part(&mut self) -> Result<Option<Vec<u8>>> {
        match &mut self.from {
            From::Cached(body) => Ok(body.take().filter(|body| !body.is_empty())),
            From::Homeserver(response) => {
                let part = response
                    .chunk()
                    .await
                    .map_err(|e| BackendError::new(ErrorCode::Network, e.to_string()))?;
                match part {
                    Some(part) if part.is_empty() => Box::pin(self.next_part()).await,
                    Some(part) => {
                        let mut part = part.to_vec();
                        if let Some(decrypt) = &mut self.decrypt {
                            decrypt.part(&mut part);
                        }
                        Ok(Some(part))
                    }
                    None => {
                        if let Some(decrypt) = &mut self.decrypt {
                            decrypt.finish()?;
                        }
                        Ok(None)
                    }
                }
            }
        }
    }
}

impl Active {
    /// Starts downloading a file whole, from the account's media cache or
    /// the homeserver, decrypted when the source is encrypted. Unlike
    /// [`Active::media_content`], the file comes a part at a time and is not
    /// added to the media cache.
    pub(super) async fn download(&self, source: &MediaSource) -> Result<MediaDownload> {
        let cached = self
            .client
            .media()
            .get_cached_media_content(&MediaRequestParameters {
                source: source.clone(),
                format: MediaFormat::File,
            })
            .await
            .context("reading the media cache")?;
        if let Some(body) = cached {
            return Ok(MediaDownload {
                total: Some(body.len() as u64),
                from: From::Cached(Some(body)),
                decrypt: None,
            });
        }
        let (mxc, decrypt) = match source {
            MediaSource::Plain(mxc) => (mxc.as_ref(), None),
            MediaSource::Encrypted(file) => (
                file.url.as_ref(),
                Some(Decrypt::new(file.as_ref().clone().into())?),
            ),
        };
        let response = self.download_response(mxc).await?;
        Ok(MediaDownload {
            total: response.content_length(),
            from: From::Homeserver(response),
            decrypt,
        })
    }

    /// The homeserver's answer to a download of `mxc`, as the account: the
    /// authenticated endpoint where the homeserver has it. A token that
    /// expired is refreshed once.
    async fn download_response(&self, mxc: &MxcUri) -> Result<Response> {
        let (server, media_id) = mxc
            .parts()
            .map_err(|_| BackendError::bad_request(format!("not a valid mxc address: {mxc}")))?;
        let versions = self
            .client
            .supported_versions()
            .await
            .context("asking the homeserver what it supports")?;
        let authenticated = get_content::v1::Request::PATH_BUILDER.is_supported(&versions);
        let mut url = self.client.homeserver();
        {
            let mut path = url
                .path_segments_mut()
                .map_err(|_| BackendError::internal("the homeserver's address has no path"))?;
            path.pop_if_empty();
            if authenticated {
                path.extend(["_matrix", "client", "v1", "media", "download"]);
            } else {
                path.extend(["_matrix", "media", "v3", "download"]);
            }
            path.extend([server.as_str(), media_id]);
        }
        let mut refreshed = false;
        loop {
            // A file as it is, with its length for the progress: an encoding
            // the client would undo hides the length (Tuwunel compresses).
            let mut request = self
                .client
                .http_client()
                .raw()
                .get(url.clone())
                .header(matrix_sdk::reqwest::header::ACCEPT_ENCODING, "identity");
            if authenticated {
                let token = self
                    .client
                    .access_token()
                    .ok_or_else(|| BackendError::internal("no access token"))?;
                request = request.bearer_auth(token);
            }
            let response = request
                .send()
                .await
                .map_err(|e| BackendError::new(ErrorCode::Network, e.to_string()))?;
            let status = response.status();
            if status.is_success() {
                return Ok(response);
            }
            if status == StatusCode::UNAUTHORIZED && authenticated && !refreshed {
                refreshed = true;
                if self.client.refresh_access_token().await.is_ok() {
                    continue;
                }
            }
            return Err(refusal(status, response).await);
        }
    }
}

/// The error of a homeserver that refused a download.
async fn refusal(status: StatusCode, response: Response) -> BackendError {
    let body: serde_json::Value = match response.bytes().await {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
        Err(_) => serde_json::Value::Null,
    };
    let text = |key: &str| body.get(key).and_then(|v| v.as_str()).map(str::to_owned);
    BackendError {
        code: ErrorCode::Matrix,
        message: text("error").unwrap_or_else(|| format!("the homeserver answered {status}")),
        matrix: Some(MatrixErrorInfo {
            errcode: text("errcode").unwrap_or_else(|| "M_UNKNOWN".to_owned()),
            status: status.as_u16(),
            retry_after_ms: body
                .get("retry_after_ms")
                .and_then(|v| v.as_u64())
                .map(|ms| ms.min(u32::MAX as u64) as u32),
        }),
    }
}

#[cfg(test)]
mod tests {
    use std::io::Read;

    use matrix_sdk_base::crypto::AttachmentEncryptor;

    use super::*;

    fn encrypt(plain: &[u8]) -> (Vec<u8>, MediaEncryptionInfo) {
        let mut reader = plain;
        let mut encryptor = AttachmentEncryptor::new(&mut reader);
        let mut cipher = Vec::new();
        encryptor.read_to_end(&mut cipher).unwrap();
        (cipher, encryptor.finish())
    }

    #[test]
    fn decrypts_in_parts_and_checks_the_hash() {
        let plain: Vec<u8> = (0..100_000).map(|i| (i % 253) as u8).collect();
        let (cipher, info) = encrypt(&plain);
        let mut decrypt = Decrypt::new(info).unwrap();
        let mut out = Vec::new();
        // Parts of any size, not aligned to the block.
        for part in cipher.chunks(4099) {
            let mut part = part.to_vec();
            decrypt.part(&mut part);
            out.extend_from_slice(&part);
        }
        decrypt.finish().unwrap();
        assert_eq!(out, plain);
    }

    #[test]
    fn refuses_a_changed_file() {
        let plain = b"the original words".to_vec();
        let (mut cipher, info) = encrypt(&plain);
        cipher[3] ^= 1;
        let mut decrypt = Decrypt::new(info).unwrap();
        decrypt.part(&mut cipher);
        assert!(decrypt.finish().is_err());
    }
}
