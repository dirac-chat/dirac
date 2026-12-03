//! Downloads of a whole file, a part at a time, for a native host that
//! writes them to disk: the file never sits in memory whole, decrypted or not.
//!
//! A download always comes from the homeserver, never from a media cache:
//! the SDK's cache knows a file by its MXC address alone, so what it holds
//! for an address may have come from another event naming the same address
//! with another key, or from a request for the ciphertext. Only bytes read
//! from the homeserver in this download are checked against the event's
//! hash and handed out. The one exception is a file the send queue holds
//! for a message not sent yet: it is on this device only, and is handed out
//! from the account's stores, as the media route answers it.

use std::{borrow::Cow, sync::Weak, time::Duration};

use aes::{
    Aes256,
    cipher::{KeyIvInit, StreamCipher},
};
use dirac_protocol::{BackendError, ErrorCode, MatrixErrorInfo};
use matrix_sdk::media::store::IgnoreMediaRetentionPolicy;
use matrix_sdk::{
    encryption::MediaEncryptionInfo,
    media::MediaRequestParameters,
    reqwest::{self, Response, StatusCode},
    ruma::{
        MxcUri,
        api::{
            Metadata, OutgoingRequestExt,
            auth_scheme::SendAccessToken,
            client::{authenticated_media::get_content, media::get_content as legacy},
        },
        events::room::{
            EncryptedFileHash, EncryptedFileHashAlgorithm, EncryptedFileInfo, MediaSource,
        },
    },
};
use sha2::{Digest, Sha256};
use tokio::sync::watch;

use super::{Active, Phase};
use crate::error::{Context, Result};

type Aes256Ctr = ctr::Ctr128BE<Aes256>;

/// How long the homeserver has to start answering (connection, request and
/// the answer's headers). A file can take as long as it takes after that.
pub(crate) const ANSWER_WAIT: Duration = Duration::from_secs(60);
/// How long the homeserver may send nothing while the file comes.
pub(crate) const IDLE_WAIT: Duration = Duration::from_secs(60);
/// The most of a refusal's body that is read, for its error code.
const ERROR_BODY: usize = 64 * 1024;

/// A file being downloaded, handed out a part at a time by
/// [`MediaDownload::next_part`]. An encrypted file comes decrypted, and its
/// last part only once its hash matched.
pub struct MediaDownload {
    body: Body,
    /// What the homeserver said the size is.
    length: Option<u64>,
    /// What the event said the size is.
    declared: Option<u64>,
    received: u64,
    idle: Duration,
    decrypt: Option<Decrypt>,
    /// The most it may hold and the moment it must be complete by, for a
    /// linked file ([`MediaDownload::linked`]).
    bounds: Option<Bounds>,
}

#[derive(Clone, Copy)]
struct Bounds {
    limit: u64,
    deadline: tokio::time::Instant,
}

/// The most a linked picture may hold: 50 MiB, Synapse's default upload
/// limit, the largest picture a Matrix message usually carries. The app has
/// no limit for its own media downloads (the homeserver's upload limit
/// bounds them), so this is the one picture size the app knows.
pub(crate) const LINKED_LIMIT: u64 = 50 * 1024 * 1024;

/// How long a linked picture may take in all, its answer included.
pub(crate) const LINKED_DEADLINE: Duration = Duration::from_secs(5 * 60);

/// Where the bytes of a download come from.
enum Body {
    /// The homeserver's answer.
    Homeserver(Response),
    /// A file the send queue holds, not uploaded yet, handed out from `at`.
    Queued { data: Vec<u8>, at: usize },
}

/// The most of a queued file handed out at once, so that progress shows.
const QUEUED_PART: usize = 1024 * 1024;

/// A whole file, or what is known of its size when it is too large.
pub enum Within {
    Body(Vec<u8>),
    TooLarge(Option<u64>),
}

/// The session a download was made in, to learn when it ends (a logout, the
/// account's removal), and with it what the host keeps for it.
#[derive(Clone)]
pub struct Session {
    phase: watch::Receiver<Phase>,
    active: Weak<Active>,
}

impl Session {
    pub(super) fn new(phase: watch::Receiver<Phase>, active: &std::sync::Arc<Active>) -> Self {
        Self {
            phase,
            active: std::sync::Arc::downgrade(active),
        }
    }

    /// Whether the session is still the account's.
    pub fn is_current(&self) -> bool {
        matches!(&*self.phase.borrow(), Phase::Active(active)
            if std::ptr::eq(std::sync::Arc::as_ptr(active), self.active.as_ptr()))
    }

    /// Resolves once the session is over.
    pub async fn ended(mut self) {
        while self.is_current() {
            if self.phase.changed().await.is_err() {
                return;
            }
        }
    }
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
            Err(damaged("the file does not match its hash"))
        }
    }
}

fn refused_linked() -> BackendError {
    BackendError::new(ErrorCode::Insecure, crate::transport::NOT_PUBLIC)
}

fn too_large(limit: u64) -> BackendError {
    BackendError::new(
        ErrorCode::BadRequest,
        format!(
            "The picture is larger than {} MB, the most Dirac saves from a link.",
            limit / (1024 * 1024)
        ),
    )
}

fn damaged(what: &str) -> BackendError {
    BackendError::new(
        ErrorCode::Internal,
        format!("{what}: it was changed or damaged on the way"),
    )
}

impl MediaDownload {
    /// A file at `url`, linked from a message instead of stored on a
    /// homeserver (the picture of a link preview or of a gallery), fetched
    /// without any account's token over the client for linked pictures
    /// ([`crate::transport::linked_client`]): https only, from public
    /// addresses only, redirects included, with no credentials in the
    /// address and no `Referer`. It may hold at most [`LINKED_LIMIT`] bytes
    /// and must be complete within [`LINKED_DEADLINE`].
    pub(crate) async fn linked(url: &str, proxy: Option<String>) -> Result<Self> {
        let parsed =
            url::Url::parse(url.trim()).map_err(|_| BackendError::bad_request("not an address"))?;
        if !matches!(parsed.scheme(), "http" | "https") || parsed.host().is_none() {
            return Err(BackendError::bad_request("only web addresses are fetched"));
        }
        crate::transport::linked_destination(&parsed).map_err(|_| refused_linked())?;
        let client = crate::transport::linked_client(proxy)?;
        Self::linked_over(&client, parsed, LINKED_LIMIT, LINKED_DEADLINE).await
    }

    async fn linked_over(
        client: &reqwest::Client,
        url: url::Url,
        limit: u64,
        deadline: Duration,
    ) -> Result<Self> {
        let deadline = tokio::time::Instant::now() + deadline;
        let mut request = client
            .get(url)
            .build()
            .map_err(|e| BackendError::internal(format!("making the request: {e}")))?;
        *request.timeout_mut() = Some(Duration::MAX);
        let wait = tokio::time::Instant::now() + ANSWER_WAIT;
        let response =
            match tokio::time::timeout_at(wait.min(deadline), client.execute(request)).await {
                Ok(Ok(response)) => response,
                Ok(Err(e)) if crate::transport::refused_linked(&e) => return Err(refused_linked()),
                Ok(Err(e)) => return Err(crate::error::from_reqwest(&e)),
                Err(_) => {
                    return Err(BackendError::new(
                        ErrorCode::Network,
                        "the website did not answer in time",
                    ));
                }
            };
        let status = response.status();
        if status != StatusCode::OK {
            return Err(BackendError::new(
                ErrorCode::Network,
                format!("the server answered {status}"),
            ));
        }
        if response
            .content_length()
            .is_some_and(|length| length > limit)
        {
            return Err(too_large(limit));
        }
        Ok(MediaDownload {
            length: response.content_length(),
            body: Body::Homeserver(response),
            declared: None,
            received: 0,
            idle: IDLE_WAIT,
            decrypt: None,
            bounds: Some(Bounds { limit, deadline }),
        })
    }

    /// The size of the file, for progress: what the homeserver says, else
    /// what the event says, which is only a hint.
    pub fn total(&self) -> Option<u64> {
        self.length.or(self.declared)
    }

    /// The next part of the file, or `None` once it is complete: as long as
    /// the homeserver said, and, for an encrypted file, with its hash
    /// matched. The event's size is never held against the file: the sending
    /// client writes it, and it is often wrong. A part is never empty.
    pub async fn next_part(&mut self) -> Result<Option<Vec<u8>>> {
        loop {
            let part = match &mut self.body {
                Body::Homeserver(response) => match self.bounds {
                    Some(bounds) => {
                        match tokio::time::timeout_at(
                            bounds.deadline,
                            next_chunk(response, self.idle),
                        )
                        .await
                        {
                            Ok(chunk) => chunk?,
                            Err(_) => {
                                return Err(BackendError::new(
                                    ErrorCode::Network,
                                    "the picture took too long to download",
                                ));
                            }
                        }
                    }
                    None => next_chunk(response, self.idle).await?,
                },
                Body::Queued { data, at } => {
                    let end = data.len().min(*at + QUEUED_PART);
                    let part = (*at < end)
                        .then(|| matrix_sdk::bytes::Bytes::copy_from_slice(&data[*at..end]));
                    *at = end;
                    part
                }
            };
            let Some(part) = part else {
                if let Some(expected) = self.length
                    && self.received != expected
                {
                    return Err(damaged(&format!(
                        "the file ended after {} of {expected} bytes",
                        self.received
                    )));
                }
                if let Some(decrypt) = &mut self.decrypt {
                    decrypt.finish()?;
                }
                return Ok(None);
            };
            if part.is_empty() {
                continue;
            }
            self.received += part.len() as u64;
            if let Some(bounds) = self.bounds
                && self.received > bounds.limit
            {
                return Err(too_large(bounds.limit));
            }
            if let Some(limit) = self.length
                && self.received > limit
            {
                return Err(damaged(&format!("the file is longer than {limit} bytes")));
            }
            let mut part = part.to_vec();
            if let Some(decrypt) = &mut self.decrypt {
                decrypt.part(&mut part);
            }
            return Ok(Some(part));
        }
    }
}

/// The next chunk of an answer's body, waiting at most `idle` for it.
async fn next_chunk(
    response: &mut Response,
    idle: Duration,
) -> Result<Option<matrix_sdk::bytes::Bytes>> {
    match tokio::time::timeout(idle, response.chunk()).await {
        Ok(Ok(chunk)) => Ok(chunk),
        Ok(Err(e)) => Err(crate::error::from_reqwest(&e)),
        Err(_) => Err(BackendError::new(
            ErrorCode::Network,
            format!("the homeserver sent nothing for {} s", idle.as_secs()),
        )),
    }
}

/// Sends `request` with no limit on how long the whole answer takes: the
/// SDK's client gives every request 30 s in all, which a large file on a
/// slow link outlasts. The answer has to start within `wait` instead, and
/// [`next_chunk`] bounds each pause in the body.
async fn send(
    client: &reqwest::Client,
    mut request: reqwest::Request,
    wait: Duration,
) -> Result<Response> {
    *request.timeout_mut() = Some(Duration::MAX);
    match tokio::time::timeout(wait, client.execute(request)).await {
        Ok(Ok(response)) => Ok(response),
        Ok(Err(e)) => Err(crate::error::from_reqwest(&e)),
        Err(_) => Err(BackendError::new(
            ErrorCode::Network,
            format!("the homeserver did not answer within {} s", wait.as_secs()),
        )),
    }
}

impl Active {
    /// Starts downloading a file whole from the homeserver, decrypted when
    /// the source is encrypted. `declared` is the size the event gives, used
    /// only to show progress when the homeserver sends no length. Unlike [`Active::media_content`], the file comes a
    /// part at a time, and the media cache is neither read nor written.
    pub(super) async fn download(
        &self,
        source: &MediaSource,
        declared: Option<u64>,
    ) -> Result<MediaDownload> {
        if let MediaSource::Plain(mxc) = source
            && let Some(media_id) = super::media::local_media_id(mxc.as_str())
        {
            // The homeserver does not have it yet: the message is still being
            // sent. Its file is the one this device queued.
            let (data, _) = self.local_media(media_id).await?;
            return Ok(MediaDownload {
                length: Some(data.len() as u64),
                body: Body::Queued { data, at: 0 },
                declared,
                received: 0,
                idle: IDLE_WAIT,
                decrypt: None,
                bounds: None,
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
        let length = response.content_length();
        Ok(MediaDownload {
            body: Body::Homeserver(response),
            length,
            declared,
            received: 0,
            idle: IDLE_WAIT,
            decrypt,
            bounds: None,
        })
    }

    /// A whole file, decrypted, as [`Active::media_content`] answers it, but
    /// only if it has at most `limit` bytes: a larger one is not read past
    /// the limit (nor at all when the homeserver states its length).
    /// A file read from the homeserver goes into the media cache.
    pub(super) async fn media_content_within(
        &self,
        request: &MediaRequestParameters,
        limit: u64,
    ) -> Result<Within> {
        let media = self.client.media();
        if let Some(body) = media
            .get_cached_media_content(request)
            .await
            .context("reading the media cache")?
        {
            return Ok(if body.len() as u64 > limit {
                Within::TooLarge(Some(body.len() as u64))
            } else {
                Within::Body(body)
            });
        }
        let mut download = self.download(&request.source, None).await?;
        if let Some(total) = download.total()
            && total > limit
        {
            return Ok(Within::TooLarge(Some(total)));
        }
        let mut body = Vec::new();
        while let Some(part) = download.next_part().await? {
            body.extend_from_slice(&part);
            if body.len() as u64 > limit {
                return Ok(Within::TooLarge(download.total()));
            }
        }
        self.client
            .media_store()
            .lock()
            .await
            .map_err(|e| BackendError::internal(format!("locking the media cache: {e}")))?
            .add_media_content(request, body.clone(), IgnoreMediaRetentionPolicy::No)
            .await
            .map_err(|e| BackendError::internal(format!("writing the media cache: {e}")))?;
        Ok(Within::Body(body))
    }

    /// The request for `mxc` on the endpoint the homeserver has: the
    /// authenticated one (stable or unstable, as Ruma chooses), or the
    /// legacy one.
    async fn download_request(&self, mxc: &MxcUri) -> Result<reqwest::Request> {
        let versions = self
            .client
            .supported_versions()
            .await
            .context("asking the homeserver what it supports")?;
        let homeserver = self.client.homeserver().to_string();
        let bad = |e: &dyn std::fmt::Display| {
            BackendError::bad_request(format!("not a valid mxc address {mxc}: {e}"))
        };
        let http: matrix_sdk::ruma::exports::http::Request<Vec<u8>> =
            if get_content::v1::Request::PATH_BUILDER.is_supported(&versions) {
                let token = self
                    .client
                    .access_token()
                    .ok_or_else(|| BackendError::internal("no access token"))?;
                get_content::v1::Request::from_uri(mxc)
                    .map_err(|e| bad(&e))?
                    .try_into_http_request(
                        &homeserver,
                        SendAccessToken::Always(&token),
                        Cow::Borrowed(&versions),
                    )
                    .map_err(|e| bad(&e))?
            } else {
                #[allow(deprecated)]
                let request = legacy::v3::Request::from_url(mxc).map_err(|e| bad(&e))?;
                request
                    .try_into_http_request(
                        &homeserver,
                        SendAccessToken::None,
                        Cow::Borrowed(&versions),
                    )
                    .map_err(|e| bad(&e))?
            };
        let mut request = reqwest::Request::try_from(http.map(reqwest::Body::from))
            .map_err(|e| BackendError::internal(format!("making the request: {e}")))?;
        // A file as it is, with its length for the progress: an encoding the
        // client would undo hides the length (Tuwunel compresses).
        request.headers_mut().insert(
            reqwest::header::ACCEPT_ENCODING,
            reqwest::header::HeaderValue::from_static("identity"),
        );
        Ok(request)
    }

    /// The homeserver's answer to a download of `mxc`, as the account. Only
    /// the whole file is taken (200). A token that expired is refreshed once.
    async fn download_response(&self, mxc: &MxcUri) -> Result<Response> {
        let mut refreshed = false;
        loop {
            let request = self.download_request(mxc).await?;
            let authenticated = request
                .headers()
                .contains_key(reqwest::header::AUTHORIZATION);
            let response = send(self.client.http_client().raw(), request, ANSWER_WAIT).await?;
            let status = response.status();
            if status == StatusCode::OK {
                return Ok(response);
            }
            if status.is_success() {
                return Err(BackendError::new(
                    ErrorCode::Internal,
                    format!("the homeserver answered {status} instead of the whole file"),
                ));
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

/// At most [`ERROR_BODY`] bytes of an answer's body.
async fn error_body(response: &mut Response) -> Vec<u8> {
    let mut bytes = Vec::new();
    while bytes.len() < ERROR_BODY {
        match next_chunk(response, Duration::from_secs(10)).await {
            Ok(Some(chunk)) => {
                let room = ERROR_BODY - bytes.len();
                bytes.extend_from_slice(&chunk[..chunk.len().min(room)]);
            }
            _ => break,
        }
    }
    bytes
}

/// The error of a homeserver that refused a download, from at most
/// [`ERROR_BODY`] bytes of its answer.
async fn refusal(status: StatusCode, mut response: Response) -> BackendError {
    let bytes = error_body(&mut response).await;
    let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or_default();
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
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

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

    /// Serves one answer whose body comes in `parts` parts of `size` bytes,
    /// one every `every`; answers the address it listens on.
    async fn trickle(parts: usize, size: usize, every: Duration) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut head = [0u8; 4096];
            let _ = socket.read(&mut head).await;
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/octet-stream\r\n\r\n",
                parts * size
            );
            socket.write_all(header.as_bytes()).await.unwrap();
            for _ in 0..parts {
                tokio::time::sleep(every).await;
                if socket.write_all(&vec![7u8; size]).await.is_err() {
                    return;
                }
            }
        });
        format!("http://{address}/file")
    }

    /// A client like the SDK's: every request has 30 s in all.
    fn sdk_like_client() -> reqwest::Client {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap()
    }

    async fn read_all(url: &str, idle: Duration) -> Result<u64> {
        let client = sdk_like_client();
        let request = client.get(url).build().unwrap();
        let mut response = send(&client, request, ANSWER_WAIT).await?;
        let mut received = 0;
        while let Some(chunk) = next_chunk(&mut response, idle).await? {
            received += chunk.len() as u64;
        }
        Ok(received)
    }

    #[tokio::test]
    async fn a_download_outlasts_the_clients_thirty_seconds() {
        // 36 s in all, never more than 2 s without a byte.
        let url = trickle(18, 1024, Duration::from_secs(2)).await;
        let started = std::time::Instant::now();
        assert_eq!(read_all(&url, IDLE_WAIT).await.unwrap(), 18 * 1024);
        assert!(started.elapsed() > Duration::from_secs(30));
    }

    async fn answer(url: &str) -> Response {
        let client = sdk_like_client();
        let request = client.get(url).build().unwrap();
        send(&client, request, ANSWER_WAIT).await.unwrap()
    }

    #[tokio::test]
    async fn the_event_s_size_never_refuses_a_file() {
        for declared in [Some(1), Some(10 * 1024), None] {
            let url = trickle(3, 1024, Duration::from_millis(10)).await;
            let mut download = MediaDownload {
                body: Body::Homeserver(answer(&url).await),
                length: Some(3 * 1024),
                declared,
                received: 0,
                idle: IDLE_WAIT,
                decrypt: None,
                bounds: None,
            };
            assert_eq!(download.total(), Some(3 * 1024));
            let mut received = 0;
            while let Some(part) = download.next_part().await.unwrap() {
                received += part.len();
            }
            assert_eq!(received, 3 * 1024, "{declared:?}");
        }
    }

    #[tokio::test]
    async fn a_queued_file_comes_whole_in_parts() {
        let data: Vec<u8> = (0..QUEUED_PART * 2 + 5).map(|i| i as u8).collect();
        let mut download = MediaDownload {
            body: Body::Queued {
                data: data.clone(),
                at: 0,
            },
            length: Some(data.len() as u64),
            declared: None,
            received: 0,
            idle: IDLE_WAIT,
            decrypt: None,
            bounds: None,
        };
        let mut parts = Vec::new();
        while let Some(part) = download.next_part().await.unwrap() {
            parts.push(part);
        }
        assert_eq!(parts.len(), 3);
        assert_eq!(parts.concat(), data);
    }

    #[tokio::test]
    async fn an_error_body_is_read_only_so_far() {
        // One chunk far past the bound, then more.
        let url = trickle(2, 3 * ERROR_BODY, Duration::from_millis(10)).await;
        let mut response = answer(&url).await;
        assert_eq!(error_body(&mut response).await.len(), ERROR_BODY);
    }

    /// A server on this device standing in for a website: it answers once
    /// with `head` and then `body`, `parts` times, every `every`.
    async fn website(head: &'static str, body: Vec<u8>, parts: usize, every: Duration) -> url::Url {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let body = body.clone();
                tokio::spawn(async move {
                    let mut request = [0u8; 4096];
                    let _ = socket.read(&mut request).await;
                    if socket.write_all(head.as_bytes()).await.is_err() {
                        return;
                    }
                    for _ in 0..parts {
                        tokio::time::sleep(every).await;
                        if socket.write_all(&body).await.is_err() {
                            return;
                        }
                    }
                });
            }
        });
        format!("http://{address}/a.png").parse().unwrap()
    }

    async fn read_linked(url: url::Url, limit: u64, deadline: Duration) -> Result<Vec<u8>> {
        let client = reqwest::Client::new();
        let mut linked = MediaDownload::linked_over(&client, url, limit, deadline).await?;
        let mut bytes = Vec::new();
        while let Some(part) = linked.next_part().await? {
            bytes.extend(part);
        }
        Ok(bytes)
    }

    #[tokio::test]
    async fn a_linked_file_is_read_within_its_bounds() {
        let ok = "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\n";
        let url = website(ok, b"image".to_vec(), 1, Duration::ZERO).await;
        assert_eq!(
            read_linked(url, 5, Duration::from_secs(10)).await.unwrap(),
            b"image"
        );
        let missing = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        let url = website(missing, Vec::new(), 0, Duration::ZERO).await;
        assert!(read_linked(url, 5, Duration::from_secs(10)).await.is_err());
    }

    #[tokio::test]
    async fn a_linked_file_larger_than_the_limit_is_refused() {
        // Said up front.
        let said = "HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\n";
        let url = website(said, b"images".to_vec(), 1, Duration::ZERO).await;
        let error = read_linked(url, 5, Duration::from_secs(10))
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::BadRequest);
        // Not said: the body is read up to the limit, no further.
        let unsaid = "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n";
        let url = website(unsaid, vec![7; 1024], 1000, Duration::ZERO).await;
        let error = read_linked(url, 4096, Duration::from_secs(10))
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::BadRequest);
        assert!(error.message.contains("larger"), "{}", error.message);
    }

    #[tokio::test]
    async fn a_linked_file_that_never_ends_stops_at_the_deadline() {
        // A part every 100 ms: never idle for long, never complete.
        let unsaid = "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n";
        let url = website(unsaid, vec![7; 16], 1000, Duration::from_millis(100)).await;
        let started = std::time::Instant::now();
        let error = read_linked(url, u64::MAX, Duration::from_millis(700))
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Network);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test]
    async fn a_linked_file_is_refused_unless_it_is_on_a_public_https_address() {
        for refused in [
            "http://example.org/a.png",
            "https://user:secret@example.org/a.png",
            "https://localhost/a.png",
            "https://127.0.0.1/a.png",
            "https://192.168.77.10/a.png",
        ] {
            let error = MediaDownload::linked(refused, None).await.err().unwrap();
            assert_eq!(error.code, ErrorCode::Insecure, "{refused}");
        }
        for not_web in [
            "file:///etc/hosts",
            "dirac-media://localhost/a",
            "not an address",
        ] {
            let refused = MediaDownload::linked(not_web, None).await.err().unwrap();
            assert_eq!(refused.code, ErrorCode::BadRequest, "{not_web}");
        }
    }

    #[tokio::test]
    async fn a_download_that_stalls_ends() {
        let url = trickle(3, 10, Duration::from_secs(3)).await;
        let error = read_all(&url, Duration::from_secs(1)).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::Network);
    }
}
