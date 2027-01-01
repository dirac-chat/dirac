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
    HttpClient,
    encryption::MediaEncryptionInfo,
    media::{MediaFormat, MediaRequestParameters, MediaThumbnailSettings},
    reqwest::{self, Response, StatusCode},
    ruma::{
        MxcUri,
        api::{
            Metadata, OutgoingRequestExt, SupportedVersions,
            auth_scheme::SendAccessToken,
            client::{
                authenticated_media::{get_content, get_content_thumbnail},
                media::{get_content as legacy, get_content_thumbnail as legacy_thumbnail},
            },
        },
        events::room::{
            EncryptedFileHash, EncryptedFileHashAlgorithm, EncryptedFileInfo, MediaSource,
        },
        time::Instant,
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
    /// The most it may hold and how long it may take, for a linked file
    /// ([`MediaDownload::linked`]).
    bounds: Option<Bounds>,
}

#[derive(Clone, Copy)]
struct Bounds {
    limit: u64,
    /// The moment it must be complete by, later by what came of it at
    /// [`LINKED_PACE`].
    deadline: tokio::time::Instant,
}

impl Bounds {
    fn deadline(&self, received: u64) -> tokio::time::Instant {
        self.deadline + Duration::from_millis(received.saturating_mul(1000) / LINKED_PACE)
    }
}

/// The most a linked picture may hold: 50 MiB, Synapse's default upload
/// limit, the largest picture a Matrix message usually carries. The app has
/// no limit for its own media downloads (the homeserver's upload limit
/// bounds them), so this is the one picture size the app knows.
pub(crate) const LINKED_LIMIT: u64 = 50 * 1024 * 1024;

/// How long a linked picture may take, its answer included, however slowly it
/// comes. One that comes no slower than [`LINKED_PACE`] may take longer.
pub(crate) const LINKED_DEADLINE: Duration = Duration::from_secs(5 * 60);

/// The bytes a second a slow network still carries, as on a plane.
const LINKED_PACE: u64 = 2_000;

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

/// The bytes that whole files being read into memory may take together,
/// shared by the reads of every account: each read takes its share before
/// its body comes (the size the homeserver states, else its limit) and
/// waits until that much is free, so that two large files read at once
/// cannot together take more than one may.
pub struct Budget {
    bytes: u64,
    free: std::sync::Arc<tokio::sync::Semaphore>,
}

impl Budget {
    pub fn new(bytes: u64) -> Self {
        let bytes = bytes.min(u32::MAX as u64);
        Self {
            bytes,
            free: std::sync::Arc::new(tokio::sync::Semaphore::new(bytes as usize)),
        }
    }

    /// Takes `bytes` of the budget (at most all of it), waiting until they
    /// are free; they are given back when the answer is dropped.
    pub async fn take(&self, bytes: u64) -> tokio::sync::OwnedSemaphorePermit {
        let bytes = bytes.min(self.bytes) as u32;
        self.free
            .clone()
            .acquire_many_owned(bytes)
            .await
            .expect("the budget is never closed")
    }
}

/// The largest file put into the media cache by [`Active::media_content_within`]:
/// the cache's own default for one file. A larger one is not copied to be
/// cached.
const CACHED_WITHIN: u64 = 20 * 1024 * 1024;

/// Reads the rest of `download` into `body`, which never takes more than
/// `limit` bytes: `false` once the file proved larger, with what was read
/// before that.
async fn read_within(download: &mut MediaDownload, body: &mut Vec<u8>, limit: u64) -> Result<bool> {
    if let Some(total) = download.total()
        && total <= limit
    {
        body.reserve_exact(total as usize);
    }
    while let Some(part) = download.next_part().await? {
        let needed = body.len() as u64 + part.len() as u64;
        if needed > limit {
            return Ok(false);
        }
        if (body.capacity() as u64) < needed {
            // Grows as a vector does, but never past the limit.
            let grown = (body.capacity() as u64 * 2).clamp(needed, limit);
            body.reserve_exact(grown as usize - body.len());
        }
        body.extend_from_slice(&part);
    }
    Ok(true)
}

/// The first `bytes` of `download`, or all of a shorter one. The rest is
/// not read: the transfer ends as the download is dropped.
async fn read_head(mut download: MediaDownload, bytes: usize) -> Result<Vec<u8>> {
    let mut head = Vec::new();
    while head.len() < bytes {
        let Some(part) = download.next_part().await? else {
            break;
        };
        let wanted = part.len().min(bytes - head.len());
        head.extend_from_slice(&part[..wanted]);
    }
    Ok(head)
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
            "Dirac can only save linked images up to {} MB.",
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
    /// ([`crate::transport::linked_client`]), from where `asked` allows
    /// (see [`crate::transport::linked_destination`]), redirects included,
    /// with no credentials in the address and no `Referer`. It may hold at
    /// most [`LINKED_LIMIT`] bytes, and must be complete within
    /// [`LINKED_DEADLINE`] unless it keeps coming at [`LINKED_PACE`].
    pub(crate) async fn linked(
        url: &str,
        proxy: Option<String>,
        asked: crate::transport::LinkedAsk,
    ) -> Result<Self> {
        let parsed =
            url::Url::parse(url.trim()).map_err(|_| BackendError::bad_request("not an address"))?;
        if !matches!(parsed.scheme(), "http" | "https") || parsed.host().is_none() {
            return Err(BackendError::bad_request("only web addresses are fetched"));
        }
        crate::transport::linked_destination(&parsed, asked).map_err(|_| refused_linked())?;
        let proxied = proxy.is_some();
        let client = crate::transport::linked_client(proxy, asked)?;
        let fetch = crate::transport::linked_get(&client, parsed, asked, proxied);
        Self::linked_over(fetch, LINKED_LIMIT, LINKED_DEADLINE).await
    }

    async fn linked_over(
        fetch: impl Future<
            Output = std::result::Result<reqwest::Response, crate::transport::LinkedFailure>,
        >,
        limit: u64,
        deadline: Duration,
    ) -> Result<Self> {
        use crate::transport::LinkedFailure;
        let deadline = tokio::time::Instant::now() + deadline;
        let wait = tokio::time::Instant::now() + ANSWER_WAIT;
        let response = match tokio::time::timeout_at(wait.min(deadline), fetch).await {
            Ok(Ok(response)) => response,
            Ok(Err(LinkedFailure::Refused)) => return Err(refused_linked()),
            Ok(Err(LinkedFailure::TooManyRedirects)) => {
                return Err(BackendError::new(ErrorCode::Network, "too many redirects"));
            }
            Ok(Err(LinkedFailure::Http(e))) => return Err(crate::error::from_reqwest(&e)),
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

    /// The size the homeserver gave, which the file is held to: a file
    /// that ends sooner or goes on longer fails. The size of a decrypted
    /// file too, which is as long as its ciphertext.
    pub fn length(&self) -> Option<u64> {
        self.length
    }

    /// The file of a homeserver's answer, as it comes: an encrypted one is
    /// not decrypted (the media pre-fetch keeps it so).
    pub(super) fn from_response(response: Response) -> Self {
        MediaDownload {
            length: response.content_length(),
            body: Body::Homeserver(response),
            declared: None,
            received: 0,
            idle: IDLE_WAIT,
            decrypt: None,
            bounds: None,
        }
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
                            bounds.deadline(self.received),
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
/// [`next_chunk`] bounds each pause in the body. It waits for the pause the
/// homeserver asked of other requests first, and one it refuses this with
/// goes for them too.
/// A request whose connection drops before the answer starts is sent again
/// on a new connection ([`crate::error::RESENDS`]), within the same `wait`.
/// `http` is the account's, `client` what carries the request; the time it
/// was sent comes with the answer, for [`refusal`].
async fn send(
    http: &HttpClient,
    client: &reqwest::Client,
    mut request: reqwest::Request,
    wait: Duration,
) -> Result<(Response, Instant)> {
    *request.timeout_mut() = Some(Duration::MAX);
    let url = request.url().clone();
    let pause = http.admitted("GET", &url);
    let Ok(sent) = tokio::time::timeout(REFUSED_PATIENCE, pause).await else {
        return Err(BackendError::new(
            ErrorCode::Network,
            "The homeserver is limiting requests. Try again later.",
        ));
    };
    let sending = async {
        let mut resends = crate::error::RESENDS.iter();
        loop {
            let again = request.try_clone();
            match crate::util::execute_logged(client, request).await {
                Ok(response) => return Ok(response),
                Err(e) if crate::error::dropped_reqwest(&e) => match (again, resends.next()) {
                    (Some(again), Some(pause)) => {
                        tokio::time::sleep(*pause).await;
                        request = again;
                    }
                    _ => return Err(crate::error::from_reqwest(&e)),
                },
                Err(e) => return Err(crate::error::from_reqwest(&e)),
            }
        }
    };
    match tokio::time::timeout(wait, sending).await {
        Ok(answer) => answer.map(|response| (response, sent)),
        Err(_) => Err(BackendError::new(
            ErrorCode::Network,
            crate::error::NO_ANSWER_IN_TIME.to_owned(),
        )),
    }
}

/// How long a download the user asked for goes on asking a homeserver that
/// refuses for a moment.
const REFUSED_PATIENCE: Duration = Duration::from_secs(60);

/// The pauses before a refused download is asked for again; the last one
/// repeats.
const REFUSED_PAUSES: [Duration; 5] = [
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(4),
    Duration::from_secs(8),
    Duration::from_secs(15),
];

/// Whether a refusal is about the moment and not about the file: a rate
/// limit, or a proxy whose homeserver is overloaded, restarting or slow.
fn refused_for_now(error: &BackendError) -> bool {
    error
        .matrix
        .as_ref()
        .is_some_and(|m| matches!(m.status, 408 | 429 | 502..=504 | 520..=524))
}

/// Starts a download the user asked for with `start`, again after a pause
/// while the homeserver refuses only for the moment
/// ([`refused_for_now`]), for up to [`REFUSED_PATIENCE`]: a download is
/// one press of a button, and nothing else would ask again. A homeserver
/// that says when to come back is not asked sooner; one that says later
/// than that is not waited for.
pub(super) async fn through_a_refusal<T, F>(mut start: impl FnMut() -> F) -> Result<T>
where
    F: Future<Output = Result<T>>,
{
    let until = tokio::time::Instant::now() + REFUSED_PATIENCE;
    let mut pauses = REFUSED_PAUSES.iter();
    let mut pause = REFUSED_PAUSES[0];
    loop {
        let error = match start().await {
            Err(error) if refused_for_now(&error) => error,
            answer => return answer,
        };
        pause = pauses.next().copied().unwrap_or(pause);
        let stated = error
            .matrix
            .as_ref()
            .and_then(|m| m.retry_after_ms)
            .map(|ms| Duration::from_millis(ms.into()))
            .unwrap_or_default();
        let wait = pause.max(stated);
        if tokio::time::Instant::now() + wait > until {
            return Err(error);
        }
        tracing::info!(%error.message, ?wait, "a download was refused for now");
        tokio::time::sleep(wait).await;
    }
}

/// The media cache, as [`cached_within`] reads it.
trait MediaCache {
    /// How many bytes the cache holds for an address, in all its forms (the
    /// file, its thumbnails), without reading them.
    async fn stored(&self, uri: &MxcUri) -> Result<Option<u64>>;
    /// What the cache holds for a request, read whole.
    async fn content(&self, request: &MediaRequestParameters) -> Result<Option<Vec<u8>>>;
}

impl MediaCache for matrix_sdk::Client {
    async fn stored(&self, uri: &MxcUri) -> Result<Option<u64>> {
        Ok(self
            .media_store()
            .lock()
            .await
            .map_err(|e| BackendError::internal(format!("locking the media cache: {e}")))?
            .media_sizes(&[uri.to_owned()])
            .await
            .map_err(|e| BackendError::internal(format!("reading the media cache: {e}")))?
            .get(uri)
            .copied())
    }

    async fn content(&self, request: &MediaRequestParameters) -> Result<Option<Vec<u8>>> {
        self.media()
            .get_cached_media_content(request)
            .await
            .context("reading the media cache")
    }
}

/// What the media cache has of a request, by what it holds for its address.
enum Cached {
    Body(Vec<u8>),
    /// It holds more than the limit for the address: so much.
    Larger(u64),
    None,
}

/// What the media cache has of a request, read only when all it holds for
/// the address is within `limit`: the cache gives a file whole, so a large
/// original kept there is never read for a preview of it.
async fn cached_within(
    cache: &impl MediaCache,
    request: &MediaRequestParameters,
    limit: u64,
) -> Result<Cached> {
    let uri = match &request.source {
        MediaSource::Plain(uri) => uri,
        MediaSource::Encrypted(file) => &file.url,
    };
    match cache.stored(uri).await? {
        None => Ok(Cached::None),
        Some(stored) if stored > limit => Ok(Cached::Larger(stored)),
        Some(_) => Ok(match cache.content(request).await? {
            Some(body) if body.len() as u64 > limit => Cached::Larger(body.len() as u64),
            Some(body) => Cached::Body(body),
            None => Cached::None,
        }),
    }
}

impl Active {
    /// Fetches notification artwork through the authenticated media API.
    /// The caller supplies the same homeserver transport with redirects off.
    pub(super) async fn notification_thumbnail(
        &self,
        client: &reqwest::Client,
        source: &MediaSource,
        settings: &MediaThumbnailSettings,
        limit: u64,
    ) -> Result<Within> {
        let (mxc, thumbnail, decrypt) = match source {
            MediaSource::Plain(mxc) => (mxc.as_ref(), Some(settings), None),
            MediaSource::Encrypted(file) => (
                file.url.as_ref(),
                None,
                Some(Decrypt::new(file.as_ref().clone().into())?),
            ),
        };
        let response = self.download_from(client, mxc, thumbnail, true).await?;
        let mut download = MediaDownload {
            length: response.content_length(),
            body: Body::Homeserver(response),
            declared: None,
            received: 0,
            idle: IDLE_WAIT,
            decrypt,
            bounds: None,
        };
        if download.total().is_some_and(|size| size > limit) {
            return Ok(Within::TooLarge(download.total()));
        }
        let mut body = Vec::new();
        if read_within(&mut download, &mut body, limit).await? {
            Ok(Within::Body(body))
        } else {
            Ok(Within::TooLarge(download.total()))
        }
    }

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
        let response = self.download_response(mxc, None).await?;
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

    /// A whole file or a thumbnail, decrypted, as [`Active::media_content`]
    /// answers it, but only if it has at most `limit` bytes: a larger one is
    /// not read past the limit (nor at all when the homeserver states its
    /// length), and its body never takes more than that. With a `budget`,
    /// the read takes its share of it first. A file read from the
    /// homeserver goes into the media cache when it is small enough.
    pub(super) async fn media_content_within(
        &self,
        request: &MediaRequestParameters,
        limit: u64,
        budget: Option<&Budget>,
    ) -> Result<Within> {
        let _waiting = self.waiting_for_media();
        if let Some(thumbnail) = self.made_thumbnail(request).await {
            let size = thumbnail.len() as u64;
            return Ok(if size > limit {
                Within::TooLarge(Some(size))
            } else {
                Within::Body(thumbnail)
            });
        }
        let request = &super::media::as_served(request);
        if let Some(body) = self.prefetched(request).await? {
            let size = body.len() as u64;
            return Ok(if size > limit {
                Within::TooLarge(Some(size))
            } else {
                Within::Body(body)
            });
        }
        match cached_within(&self.client, request, limit).await? {
            Cached::Body(body) => return Ok(Within::Body(body)),
            // A file the send queue holds is on this device only.
            Cached::Larger(size)
                if matches!(&request.source, MediaSource::Plain(mxc)
                    if super::media::local_media_id(mxc.as_str()).is_some()) =>
            {
                return Ok(Within::TooLarge(Some(size)));
            }
            // The file may be larger than the limit, or something else the
            // cache holds for its address: the homeserver's answer tells.
            Cached::Larger(_) | Cached::None => {}
        }
        let mut download = match (&request.source, &request.format) {
            // A thumbnail the homeserver makes. One of an encrypted file is
            // the file itself, as the SDK has it.
            (MediaSource::Plain(mxc), MediaFormat::Thumbnail(settings))
                if super::media::local_media_id(mxc.as_str()).is_none() =>
            {
                let response = self.download_response(mxc, Some(settings)).await?;
                MediaDownload {
                    length: response.content_length(),
                    body: Body::Homeserver(response),
                    declared: None,
                    received: 0,
                    idle: IDLE_WAIT,
                    decrypt: None,
                    bounds: None,
                }
            }
            _ => self.download(&request.source, None).await?,
        };
        if let Some(total) = download.total()
            && total > limit
        {
            return Ok(Within::TooLarge(Some(total)));
        }
        let _share = match budget {
            Some(budget) => Some(budget.take(download.total().unwrap_or(limit)).await),
            None => None,
        };
        let mut body = Vec::new();
        if !read_within(&mut download, &mut body, limit).await? {
            return Ok(Within::TooLarge(download.total()));
        }
        if body.len() as u64 > CACHED_WITHIN {
            return Ok(Within::Body(body));
        }
        let store = self
            .client
            .media_store()
            .lock()
            .await
            .map_err(|e| BackendError::internal(format!("locking the media cache: {e}")))?;
        // The media of an event deleted while this was read are not kept.
        if !self.client.media().is_deleted_media(&request.source) {
            store
                .add_media_content(request, body.clone(), IgnoreMediaRetentionPolicy::No)
                .await
                .map_err(|e| BackendError::internal(format!("writing the media cache: {e}")))?;
        }
        Ok(Within::Body(body))
    }

    /// The first `bytes` of a file or a thumbnail that is not encrypted, from
    /// what is kept of it, else from the homeserver, whose transfer ends
    /// there. They are not the file: the media cache does not get them.
    pub(super) async fn media_head(
        &self,
        request: &MediaRequestParameters,
        bytes: usize,
    ) -> Result<Vec<u8>> {
        let _waiting = self.waiting_for_media();
        let MediaSource::Plain(mxc) = &request.source else {
            return Err(BackendError::bad_request("encrypted media has no head"));
        };
        let kept = match self.prefetched(request).await? {
            Some(body) => Some(body),
            None => match cached_within(&self.client, request, CACHED_WITHIN).await? {
                Cached::Body(body) => Some(body),
                Cached::Larger(_) | Cached::None => None,
            },
        };
        if let Some(mut body) = kept {
            body.truncate(bytes);
            return Ok(body);
        }
        let download = match &request.format {
            MediaFormat::Thumbnail(settings) => {
                let response = self.download_response(mxc, Some(settings)).await?;
                MediaDownload {
                    length: response.content_length(),
                    body: Body::Homeserver(response),
                    declared: None,
                    received: 0,
                    idle: IDLE_WAIT,
                    decrypt: None,
                    bounds: None,
                }
            }
            MediaFormat::File => self.download(&request.source, None).await?,
        };
        read_head(download, bytes).await
    }

    /// The request for `mxc` on the endpoint the homeserver has: the
    /// authenticated one (stable or unstable, as Ruma chooses), or the
    /// legacy one.
    async fn download_request(
        &self,
        mxc: &MxcUri,
        thumbnail: Option<&MediaThumbnailSettings>,
        authenticated_only: bool,
    ) -> Result<reqwest::Request> {
        let versions = if authenticated_only {
            // Ask only the signed-in homeserver, including when its
            // versions response is not in this client's cache.
            self.client
                .supported_versions_cached()
                .await
                .ok()
                .flatten()
                .unwrap_or_else(|| {
                    SupportedVersions::from_parts(&["v1.11".into()], &Default::default())
                })
        } else {
            self.client
                .supported_versions()
                .await
                .context("asking the homeserver what it supports")?
        };
        let homeserver = self.client.homeserver().to_string();
        let bad = |e: &dyn std::fmt::Display| {
            BackendError::bad_request(format!("not a valid mxc address {mxc}: {e}"))
        };
        let authenticated = get_content::v1::Request::PATH_BUILDER.is_supported(&versions);
        if authenticated_only && !authenticated {
            return Err(BackendError::not_found(
                "authenticated media is unavailable",
            ));
        }
        let token = match authenticated {
            true => Some(
                self.client
                    .access_token()
                    .ok_or_else(|| BackendError::internal("no access token"))?,
            ),
            false => None,
        };
        let access = match &token {
            Some(token) => SendAccessToken::Always(token),
            None => SendAccessToken::None,
        };
        let versions = Cow::Borrowed(&versions);
        let http: matrix_sdk::ruma::exports::http::Request<Vec<u8>> =
            match (thumbnail, authenticated) {
                (Some(settings), true) => {
                    let mut request = get_content_thumbnail::v1::Request::from_uri(
                        mxc,
                        settings.width,
                        settings.height,
                    )
                    .map_err(|e| bad(&e))?;
                    request.method = Some(settings.method.clone());
                    request.animated = Some(settings.animated);
                    request.try_into_http_request(&homeserver, access, versions)
                }
                (Some(settings), false) => legacy_thumbnail_request(mxc, settings)
                    .map_err(|e| bad(&e))?
                    .try_into_http_request(&homeserver, access, versions),
                (None, true) => get_content::v1::Request::from_uri(mxc)
                    .map_err(|e| bad(&e))?
                    .try_into_http_request(&homeserver, access, versions),
                (None, false) => {
                    #[allow(deprecated)]
                    let request = legacy::v3::Request::from_url(mxc).map_err(|e| bad(&e))?;
                    request.try_into_http_request(&homeserver, access, versions)
                }
            }
            .map_err(|e| bad(&e))?;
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
    pub(super) async fn download_response(
        &self,
        mxc: &MxcUri,
        thumbnail: Option<&MediaThumbnailSettings>,
    ) -> Result<Response> {
        self.download_from(&self.client.http_client().raw(), mxc, thumbnail, false)
            .await
    }

    /// The homeserver's answer to `/_matrix/client/v1/media/preview_url` for
    /// `url` at day timestamp `ts`, as the account. Only 200 OK is taken; an
    /// expired token is refreshed once and 429 `Retry-After` is parsed.
    pub(super) async fn preview_url_response(&self, url: &str, ts: u64) -> Result<Response> {
        let http = self.client.http_client();
        super::raw::unless_over(http)?;
        let client = http.raw();
        let mut refreshed = false;
        loop {
            let token = self
                .client
                .access_token()
                .ok_or_else(|| BackendError::internal("no access token"))?;
            let mut target = self.client.homeserver();
            target.set_path("/_matrix/client/v1/media/preview_url");
            target
                .query_pairs_mut()
                .append_pair("url", url)
                .append_pair("ts", &ts.to_string());
            let request = client
                .get(target)
                .bearer_auth(&token)
                .build()
                .map_err(|e| BackendError::internal(format!("making the request: {e}")))?;
            let asked = request.url().clone();
            let (response, sent) = send(http, &client, request, ANSWER_WAIT).await?;
            let status = response.status();
            if status == StatusCode::OK {
                return Ok(response);
            }
            if status.is_success() {
                return Err(BackendError::new(
                    ErrorCode::Internal,
                    format!("the homeserver answered {status} instead of the preview"),
                ));
            }
            if status == StatusCode::UNAUTHORIZED
                && !refreshed
                && super::auth::renew_token(&self.client, &token).await
            {
                refreshed = true;
                continue;
            }
            return Err(refusal(http, &asked, sent, response).await);
        }
    }

    async fn download_from(
        &self,
        client: &reqwest::Client,
        mxc: &MxcUri,
        thumbnail: Option<&MediaThumbnailSettings>,
        authenticated_only: bool,
    ) -> Result<Response> {
        let http = self.client.http_client();
        super::raw::unless_over(http)?;
        let mut refreshed = false;
        loop {
            let request = self
                .download_request(mxc, thumbnail, authenticated_only)
                .await?;
            let authenticated = request
                .headers()
                .contains_key(reqwest::header::AUTHORIZATION);
            let sent_with = self.client.access_token();
            let asked = request.url().clone();
            let (response, sent) = send(http, client, request, ANSWER_WAIT).await?;
            let status = response.status();
            if status == StatusCode::OK {
                if super::web_page::may_be_a_page(&response)
                    && !super::web_page::homeserver_answers(&self.client).await
                {
                    return Err(super::web_page::not_the_homeserver());
                }
                return Ok(response);
            }
            if status.is_success() {
                return Err(BackendError::new(
                    ErrorCode::Internal,
                    format!("the homeserver answered {status} instead of the whole file"),
                ));
            }
            if status == StatusCode::UNAUTHORIZED
                && authenticated
                && !authenticated_only
                && !refreshed
            {
                refreshed = true;
                // A token another request's refresh replaced meanwhile is
                // not refreshed again: that would replace the new one, which
                // the other requests carry now.
                if let Some(sent_with) = sent_with
                    && super::auth::renew_token(&self.client, &sent_with).await
                {
                    continue;
                }
            }
            return Err(refusal(http, &asked, sent, response).await);
        }
    }
}

/// The legacy request for a thumbnail, for a homeserver without the
/// authenticated endpoints.
#[allow(deprecated)]
fn legacy_thumbnail_request(
    mxc: &MxcUri,
    settings: &MediaThumbnailSettings,
) -> std::result::Result<legacy_thumbnail::v3::Request, matrix_sdk::ruma::IdParseError> {
    let mut request =
        legacy_thumbnail::v3::Request::from_url(mxc, settings.width, settings.height)?;
    request.method = Some(settings.method.clone());
    request.animated = Some(settings.animated);
    Ok(request)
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

/// The error of a homeserver that refused a download from `asked`, sent at
/// `sent`, from at most [`ERROR_BODY`] bytes of its answer. A rate limit goes for the other
/// requests to the homeserver too, unless it is the word of another host the
/// homeserver sent the download to.
async fn refusal(
    http: &HttpClient,
    asked: &url::Url,
    sent: Instant,
    mut response: Response,
) -> BackendError {
    let status = response.status();
    // The wait a 429 asks for in its header (the spec's since v1.10), for
    // a body that does not say it.
    let header = response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .cloned();
    let stated = header
        .as_ref()
        .and_then(|value| value.to_str().ok())
        .and_then(|value| crate::prefetch::gate::retry_after(value, std::time::SystemTime::now()))
        .map(|wait| u64::try_from(wait.as_millis()).unwrap_or(u64::MAX));
    let bytes = error_body(&mut response).await;
    let body: serde_json::Value = crate::util::from_json_slice(&bytes).unwrap_or_default();
    let retry_after = body
        .get("retry_after_ms")
        .and_then(|v| v.as_u64())
        .or(stated);
    if matches!(status.as_u16(), 429 | 503) && response.url().authority() == asked.authority() {
        let header = header.as_ref().map(|value| value.as_bytes());
        http.answered(asked, sent, status.as_u16(), header, &bytes);
    }
    let text = |key: &str| body.get(key).and_then(|v| v.as_str()).map(str::to_owned);
    BackendError {
        code: ErrorCode::Matrix,
        message: text("error").unwrap_or_else(|| format!("the homeserver answered {status}")),
        matrix: Some(MatrixErrorInfo {
            errcode: text("errcode").unwrap_or_else(|| "M_UNKNOWN".to_owned()),
            status: status.as_u16(),
            retry_after_ms: retry_after.map(|ms| ms.min(u32::MAX as u64) as u32),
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

    fn refusal_of(status: u16, retry_after_ms: Option<u32>) -> BackendError {
        BackendError {
            code: ErrorCode::Matrix,
            message: "Server is unavailable".to_owned(),
            matrix: Some(MatrixErrorInfo {
                errcode: "M_UNKNOWN".to_owned(),
                status,
                retry_after_ms,
            }),
        }
    }

    /// Runs a download refused with `refusals` in turn, then given; answers
    /// what came, how often it was asked for and how long it took.
    async fn refused_with(refusals: Vec<BackendError>) -> (Result<()>, usize, Duration) {
        let began = tokio::time::Instant::now();
        let asked = std::cell::Cell::new(0);
        let answer = through_a_refusal(|| {
            let answer = refusals.get(asked.get()).cloned().map_or(Ok(()), Err);
            asked.set(asked.get() + 1);
            async move { answer }
        })
        .await;
        (answer, asked.get(), began.elapsed())
    }

    #[tokio::test(start_paused = true)]
    async fn a_download_refused_for_a_moment_is_asked_for_again() {
        for status in [408, 429, 502, 503, 504, 520, 522, 524] {
            let (answer, asked, took) = refused_with(vec![refusal_of(status, None); 3]).await;
            assert!(answer.is_ok(), "{status}");
            assert_eq!((asked, took.as_secs()), (4, 7), "{status}");
        }
        // Not sooner than the homeserver says.
        let (answer, _, took) = refused_with(vec![refusal_of(429, Some(20_000))]).await;
        assert!(answer.is_ok());
        assert_eq!(took.as_secs(), 20);
    }

    #[tokio::test(start_paused = true)]
    async fn a_download_refused_for_good_or_too_long_fails() {
        for status in [400, 403, 404, 500] {
            let (answer, asked, _) = refused_with(vec![refusal_of(status, None)]).await;
            assert_eq!(answer.unwrap_err().matrix.unwrap().status, status);
            assert_eq!(asked, 1, "{status}");
        }
        let (answer, asked, _) = refused_with(vec![refusal_of(429, Some(600_000))]).await;
        assert!(answer.is_err());
        assert_eq!(asked, 1);
        let (answer, _, took) = refused_with(vec![refusal_of(503, None); 100]).await;
        assert_eq!(answer.unwrap_err().message, "Server is unavailable");
        assert!(took <= REFUSED_PATIENCE);
    }

    fn encrypt(plain: &[u8]) -> (Vec<u8>, MediaEncryptionInfo) {
        let mut reader = plain;
        let mut encryptor = AttachmentEncryptor::new(&mut reader);
        let mut cipher = Vec::new();
        encryptor.read_to_end(&mut cipher).unwrap();
        (cipher, encryptor.finish())
    }

    /// The media of an event deleted while a read of them went on, or
    /// before, come in the answer and are not kept in the media cache; other
    /// media are kept as before.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_media_of_a_deleted_event_are_not_kept_by_a_read_within_a_limit() {
        let (_account, active, _dir, _) = crate::account::auth::tests::signed_in(|received| {
            received
                .path
                .contains("/media/")
                .then(|| (200, serde_json::json!("pixels")))
        })
        .await;
        let file = |uri: &str| MediaRequestParameters {
            source: MediaSource::Plain(uri.into()),
            format: MediaFormat::File,
        };
        let kept = async |request: &MediaRequestParameters| {
            active
                .client
                .media_store()
                .lock()
                .await
                .unwrap()
                .get_media_content(request)
                .await
                .unwrap()
                .is_some()
        };
        let deleted = file("mxc://example.org/deleted");
        active
            .client
            .media()
            .forget_deleted_media([matrix_sdk::ruma::OwnedMxcUri::from(
                "mxc://example.org/deleted",
            )])
            .await
            .unwrap();

        let read = active
            .media_content_within(&deleted, 1024, None)
            .await
            .unwrap();
        assert!(matches!(read, Within::Body(body) if body == b"\"pixels\""));
        assert!(
            !kept(&deleted).await,
            "the media of a deleted event were kept"
        );

        let other = file("mxc://example.org/other");
        active
            .media_content_within(&other, 1024, None)
            .await
            .unwrap();
        assert!(kept(&other).await, "other media are kept");
    }

    #[tokio::test]
    async fn the_head_of_a_file_is_never_kept_as_the_file() {
        let (_account, active, _dir, _) = crate::account::auth::tests::signed_in(|received| {
            received
                .path
                .contains("/media/")
                .then(|| (200, serde_json::json!("pixels")))
        })
        .await;
        let file = MediaRequestParameters {
            source: MediaSource::Plain("mxc://example.org/moving".into()),
            format: MediaFormat::File,
        };
        // At the same time as someone who wants all of it.
        let (head, whole) = tokio::join!(
            active.media_head(&file, 3),
            active.media_content_within(&file, 1024, None)
        );
        assert_eq!(head.unwrap(), b"\"pi");
        assert!(matches!(whole.unwrap(), Within::Body(body) if body == b"\"pixels\""));
        // From what is kept, and one that was only looked at is not kept.
        assert_eq!(active.media_head(&file, 3).await.unwrap(), b"\"pi");
        let other = MediaRequestParameters {
            source: MediaSource::Plain("mxc://example.org/looked-at".into()),
            format: MediaFormat::File,
        };
        assert_eq!(active.media_head(&other, 100).await.unwrap(), b"\"pixels\"");
        let kept = active
            .client
            .media()
            .get_cached_media_content(&other)
            .await
            .unwrap();
        assert!(kept.is_none(), "the head was kept");
    }

    #[tokio::test]
    async fn the_homeservers_transfer_ends_at_the_head() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        const SIZE: usize = 64 * 1024 * 1024;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let sent = Arc::new(AtomicUsize::new(0));
        let counted = sent.clone();
        let served = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut asked = [0u8; 4096];
            let _ = socket.read(&mut asked).await;
            let header = format!("HTTP/1.1 200 OK\r\nContent-Length: {SIZE}\r\n\r\n");
            socket.write_all(header.as_bytes()).await.unwrap();
            let part = vec![7u8; 16 * 1024];
            while counted.load(Ordering::SeqCst) < SIZE {
                if socket.write_all(&part).await.is_err() {
                    return;
                }
                counted.fetch_add(part.len(), Ordering::SeqCst);
            }
        });
        let download = MediaDownload {
            body: Body::Homeserver(answer(&format!("http://{address}/file")).await),
            length: Some(SIZE as u64),
            declared: None,
            received: 0,
            idle: IDLE_WAIT,
            decrypt: None,
            bounds: None,
        };
        let head = read_head(download, 64 * 1024).await.unwrap();
        assert_eq!(head, vec![7u8; 64 * 1024]);
        // The connection is gone: the homeserver cannot send any more of it.
        tokio::time::timeout(Duration::from_secs(10), served)
            .await
            .expect("the transfer goes on")
            .unwrap();
        // What the sockets took in before that is all there is over it.
        let sent = sent.load(Ordering::SeqCst);
        assert!(sent < SIZE / 4, "{sent} bytes were sent");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_download_whose_connection_drops_before_the_answer_is_asked_again() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let asked = Arc::new(AtomicUsize::new(0));
        let counted = asked.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = [0u8; 4096];
                let _ = socket.read(&mut request).await;
                // The first connection drops before a byte of the answer.
                if counted.fetch_add(1, Ordering::SeqCst) == 0 {
                    continue;
                }
                let _ = socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nfile",
                    )
                    .await;
            }
        });
        let client = crate::transport::client(None).unwrap();
        let account = account_client(&format!("http://{address}")).await;
        let request = client
            .get(format!(
                "http://{address}/_matrix/client/v1/media/download/a.b/c"
            ))
            .build()
            .unwrap();
        let wait = Duration::from_secs(10);
        let (response, _) = send(account.http_client(), &client, request, wait)
            .await
            .unwrap();
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"file");
        assert_eq!(asked.load(Ordering::SeqCst), 2);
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

    /// A client like the SDK's: every request has a client-wide total timeout.
    fn sdk_like_client(timeout: Duration) -> reqwest::Client {
        reqwest::Client::builder().timeout(timeout).build().unwrap()
    }

    /// The SDK's client of an account of `url`'s homeserver.
    async fn account_client(url: &str) -> matrix_sdk::Client {
        matrix_sdk::Client::builder()
            .homeserver_url(url)
            .build()
            .await
            .unwrap()
    }

    async fn read_all_with(url: &str, idle: Duration, client_timeout: Duration) -> Result<u64> {
        let client = sdk_like_client(client_timeout);
        let request = client.get(url).build().unwrap();
        let account = account_client(url).await;
        let (mut response, _) = send(account.http_client(), &client, request, ANSWER_WAIT).await?;
        let mut received = 0;
        while let Some(chunk) = next_chunk(&mut response, idle).await? {
            received += chunk.len() as u64;
        }
        Ok(received)
    }

    async fn read_all(url: &str, idle: Duration) -> Result<u64> {
        read_all_with(url, idle, Duration::from_secs(30)).await
    }

    /// A download waits for the pause the homeserver asked another request
    /// for, and one it refuses makes the others wait.
    #[tokio::test]
    async fn a_download_keeps_to_the_homeservers_pause() {
        let url = trickle(1, 16, Duration::ZERO).await;
        let asked = url::Url::parse(&url).unwrap();
        let account = account_client(&url).await;
        account
            .http_client()
            .answered(&asked, Instant::now(), 503, Some(b"1"), b"");
        let started = std::time::Instant::now();
        assert_eq!(read_all(&url, IDLE_WAIT).await.unwrap(), 16);
        assert!(started.elapsed() >= Duration::from_secs(1));

        let busy = crate::account::fake::homeserver(|_| (503, serde_json::json!({}))).await;
        let asked = url::Url::parse(&busy).unwrap();
        let answer = answer(&busy).await;
        let account = account_client(&busy).await;
        assert!(matrix_sdk::homeserver_refused_until(&asked).is_none());
        refusal(account.http_client(), &asked, Instant::now(), answer).await;
        assert!(matrix_sdk::homeserver_refused_until(&asked).is_some());
    }

    #[tokio::test]
    async fn a_download_outlasts_the_clients_thirty_seconds() {
        // 300 ms in all against a 120 ms client-wide timeout: `send` overrides
        // the client's total timeout with `Duration::MAX`, leaving only idle checks.
        let url = trickle(6, 1024, Duration::from_millis(50)).await;
        let started = std::time::Instant::now();
        assert_eq!(
            read_all_with(&url, IDLE_WAIT, Duration::from_millis(120))
                .await
                .unwrap(),
            6 * 1024
        );
        assert!(started.elapsed() > Duration::from_millis(200));
    }

    async fn answer(url: &str) -> Response {
        let client = sdk_like_client(Duration::from_secs(30));
        let request = client.get(url).build().unwrap();
        client.execute(request).await.unwrap()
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
    async fn a_file_read_within_a_limit_never_takes_more() {
        // Three parts of 1 KiB, and no length: the third is past the limit.
        let url = trickle(3, 1024, Duration::from_millis(10)).await;
        let mut download = MediaDownload {
            body: Body::Homeserver(answer(&url).await),
            length: None,
            declared: None,
            received: 0,
            idle: IDLE_WAIT,
            decrypt: None,
            bounds: None,
        };
        let mut body = Vec::new();
        let limit = 2 * 1024 + 512;
        assert!(!read_within(&mut download, &mut body, limit).await.unwrap());
        assert_eq!(body.len(), 2 * 1024);
        assert!(body.capacity() as u64 <= limit, "{}", body.capacity());
        // One that fits is read whole.
        let url = trickle(3, 1024, Duration::from_millis(10)).await;
        let mut download = MediaDownload {
            body: Body::Homeserver(answer(&url).await),
            length: None,
            declared: None,
            received: 0,
            idle: IDLE_WAIT,
            decrypt: None,
            bounds: None,
        };
        let mut body = Vec::new();
        assert!(
            read_within(&mut download, &mut body, 3 * 1024)
                .await
                .unwrap()
        );
        assert_eq!(body.len(), 3 * 1024);
        assert!(body.capacity() <= 3 * 1024);
    }

    /// A media cache that holds `stored` bytes for every address, and must
    /// not be read whole unless `readable`.
    struct Holding {
        stored: Option<u64>,
        readable: bool,
    }

    impl MediaCache for Holding {
        async fn stored(&self, _: &MxcUri) -> Result<Option<u64>> {
            Ok(self.stored)
        }

        async fn content(&self, _: &MediaRequestParameters) -> Result<Option<Vec<u8>>> {
            assert!(self.readable, "the cache was read whole");
            Ok(self.stored.map(|size| vec![1; size as usize]))
        }
    }

    #[tokio::test]
    async fn a_cached_file_larger_than_a_preview_s_limit_is_not_read() {
        let request = MediaRequestParameters {
            source: MediaSource::Plain("mxc://example.org/original".into()),
            format: MediaFormat::File,
        };
        let limit = 8 * 1024;
        let large = Holding {
            stored: Some(9 * 1024),
            readable: false,
        };
        assert!(matches!(
            cached_within(&large, &request, limit).await.unwrap(),
            Cached::Larger(9216)
        ));
        let small = Holding {
            stored: Some(4 * 1024),
            readable: true,
        };
        assert!(matches!(
            cached_within(&small, &request, limit).await.unwrap(),
            Cached::Body(body) if body.len() == 4096
        ));
        let none = Holding {
            stored: None,
            readable: false,
        };
        assert!(matches!(
            cached_within(&none, &request, limit).await.unwrap(),
            Cached::None
        ));
    }

    #[tokio::test]
    async fn reads_share_the_budget() {
        let budget = Budget::new(100);
        let first = budget.take(80).await;
        // A second read of 80 waits for the first.
        let second = tokio::time::timeout(Duration::from_millis(100), budget.take(80)).await;
        assert!(second.is_err());
        // A small one goes on beside it.
        let small = tokio::time::timeout(Duration::from_millis(100), budget.take(20)).await;
        assert!(small.is_ok());
        drop(small);
        drop(first);
        let second = tokio::time::timeout(Duration::from_millis(100), budget.take(80)).await;
        assert!(second.is_ok());
        // More than all of it takes all of it.
        drop(second);
        let all = tokio::time::timeout(Duration::from_millis(100), budget.take(1000)).await;
        assert!(all.is_ok());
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
        let fetch = async move {
            client
                .get(url)
                .send()
                .await
                .map_err(crate::transport::LinkedFailure::Http)
        };
        let mut linked = MediaDownload::linked_over(fetch, limit, deadline).await?;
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
        assert!(
            error.message.contains("only save linked images"),
            "{}",
            error.message
        );
    }

    #[tokio::test]
    async fn a_linked_file_that_never_ends_stops_at_the_deadline() {
        // A part every 15 ms: never idle for long, never complete.
        let unsaid = "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n";
        let url = website(unsaid, vec![7; 16], 1000, Duration::from_millis(15)).await;
        let started = std::time::Instant::now();
        let error = read_linked(url, u64::MAX, Duration::from_millis(100))
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Network);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test]
    async fn a_linked_file_may_take_longer_while_it_comes_fast_enough() {
        // A kilobyte every 15 ms, 450 ms in all.
        let unsaid = "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n";
        let url = website(unsaid, vec![7; 1024], 30, Duration::from_millis(15)).await;
        let started = std::time::Instant::now();
        let deadline = Duration::from_millis(100);
        let whole = read_linked(url, u64::MAX, deadline).await.unwrap();
        assert_eq!(whole.len(), 30 * 1024);
        assert!(started.elapsed() > deadline * 2);
    }

    #[tokio::test]
    async fn a_linked_file_is_refused_unless_it_is_on_a_public_https_address() {
        use crate::transport::LinkedAsk::{ByTheApp, ByTheUsersSave};
        for refused in [
            "http://example.org/a.png",
            "https://user:secret@example.org/a.png",
            "https://localhost/a.png",
            "https://127.0.0.1/a.png",
            "https://192.168.77.10/a.png",
        ] {
            let error = MediaDownload::linked(refused, None, ByTheApp)
                .await
                .err()
                .unwrap();
            assert_eq!(error.code, ErrorCode::Insecure, "{refused}");
        }
        // Credentials in the address, whoever asks.
        for refused in [
            "http://user:secret@example.org/a.png",
            "https://user@192.168.77.10/a.png",
        ] {
            let error = MediaDownload::linked(refused, None, ByTheUsersSave)
                .await
                .err()
                .unwrap();
            assert_eq!(error.code, ErrorCode::Insecure, "{refused}");
        }
        for not_web in [
            "file:///etc/hosts",
            "dirac-media://localhost/a",
            "not an address",
        ] {
            let refused = MediaDownload::linked(not_web, None, ByTheUsersSave)
                .await
                .err()
                .unwrap();
            assert_eq!(refused.code, ErrorCode::BadRequest, "{not_web}");
        }
    }

    /// The user's Save fetches a picture on their own device or network, as
    /// v1.9.3 saved it, over plain http too; the app on its own does not.
    #[tokio::test]
    async fn the_users_save_fetches_a_picture_on_their_own_network() {
        use crate::transport::LinkedAsk::{ByTheApp, ByTheUsersSave};
        let ok = "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\n";
        let url = website(ok, b"image".to_vec(), 1, Duration::ZERO).await;
        let mut saved = MediaDownload::linked(url.as_str(), None, ByTheUsersSave)
            .await
            .unwrap();
        let mut bytes = Vec::new();
        while let Some(part) = saved.next_part().await.unwrap() {
            bytes.extend(part);
        }
        assert_eq!(bytes, b"image");
        let refused = MediaDownload::linked(url.as_str(), None, ByTheApp)
            .await
            .err()
            .unwrap();
        assert_eq!(refused.code, ErrorCode::Insecure);
    }

    #[tokio::test]
    async fn a_download_that_stalls_ends() {
        let url = trickle(3, 10, Duration::from_millis(300)).await;
        let error = read_all(&url, Duration::from_millis(80)).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::Network);
    }
}
