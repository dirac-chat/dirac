//! Matrix media by URL, at the same addresses as the apps' `dirac-media`
//! scheme, under `/_dirac/media`:
//!
//! ```text
//! /_dirac/media/<account>/download/<server>/<media ID>
//! /_dirac/media/<account>/thumbnail/<server>/<media ID>?width=96&height=96&method=crop&animated=true
//! /_dirac/media/<account>/encrypted/<server>/<media ID>?file=<the event's `file`, as base64url JSON>
//! ```
//!
//! The backend fetches the file for the account, from its media cache or the
//! homeserver, and decrypts an encrypted one; the browser never holds a
//! token. Answers honor `Range`. With `download=<name>`, the whole file is
//! streamed from the homeserver as an attachment named so, a part at a time,
//! decrypted and its hash checked as it comes, so that a large file is never
//! held whole. Each part is sent once the next has come, and the last once
//! the file is complete and its hash matched: a file that fails its check
//! at the end stops one part short of its length, and the browser calls the
//! download failed. A page that shows why a download cannot start, which no
//! browser does, starts it first with `prepare=<a key it made up>`: the
//! answer is empty once the homeserver gave the file, else the failure with
//! its reason, and the same address with `prepared=<the key>` instead then
//! streams that same file ([`Prepared`]). Only pictures, sound and video are named by their type, and
//! every answer forbids running anything, so that no file can act as a page
//! of the server's origin.

use std::{
    collections::{HashMap, VecDeque},
    panic::AssertUnwindSafe,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    body::{Body, Bytes},
    http::{HeaderValue, Method, Response, header},
};
pub use dirac_core::media_http::{MediaUrl, parse};
use dirac_core::{
    Backend, MediaDownload, Within,
    media_http::{
        self, PICTURE_HEAD, content_type, failure_status, is_queued as queued, mxc_of, picture_kind,
    },
    protocol::BackendError,
};
use futures_util::{FutureExt, future::BoxFuture};
use matrix_sdk::ruma::{MxcUri, events::room::MediaSource};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use tokio::sync::watch;

/// Bodies kept in memory for the requests that come in a row for one file,
/// as a video's do while it plays and seeks.
const CACHED_BODIES: usize = 8;
const CACHED_BYTES: usize = 512 * 1024 * 1024;
/// How long a fetch goes on once no request waits for it: a video that seeks
/// gives one request up for the next, a closed tab asks no more.
const ABANDONED_AFTER: Duration = if cfg!(test) {
    Duration::from_millis(50)
} else {
    Duration::from_secs(5)
};
/// The status of a file larger than the page asked for (`within`).
const TOO_LARGE: u16 = 413;
/// The status of the media of a message deleted while the server ran.
const GONE: u16 = 410;

/// How long a download that was started waits for the browser to take it,
/// and how many wait at once at most.
const PREPARED_LIFE: Duration = Duration::from_secs(30);
const PREPARED: usize = 16;

/// A download that was started and that the browser is about to take.
pub(crate) struct Prepared {
    file: MediaDownload,
    /// What was read of it already, which shows whether it is a picture.
    read: Vec<u8>,
    /// Whether that is all of it.
    ended: bool,
}

impl Prepared {
    /// Reads the first bytes of a download.
    pub(crate) async fn begin(mut file: MediaDownload) -> Result<Self, BackendError> {
        let mut read = Vec::new();
        let mut ended = false;
        while !ended && read.len() < PICTURE_HEAD {
            match file.next_part().await? {
                Some(part) => read.extend_from_slice(&part),
                None => ended = true,
            }
        }
        Ok(Self { file, read, ended })
    }

    /// The type of the picture it is, if it is one.
    pub(crate) fn picture(&self) -> Option<&'static str> {
        picture_kind(&self.read).map(|(mime, _)| mime)
    }
}

/// The value of `name` in a query.
pub(crate) fn asked(query: Option<&str>, name: &str) -> Option<String> {
    url::form_urlencoded::parse(query?.as_bytes())
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.into_owned())
        .filter(|value| !value.is_empty() && value.len() <= 128)
}

type Fetched = Result<Arc<Vec<u8>>, (u16, String)>;

/// Recent bodies, and fetches under way that several requests wait on.
///
/// Each fetch runs on its own, never in a request that waits for it: a
/// browser gives requests up at any moment (a tab closes while its pictures
/// load), and a fetch left half done without anybody to go on with it would
/// keep what it holds of the media store from every other one.
#[derive(Clone, Default)]
pub struct Cache(Arc<Bodies>);

/// What a [`Cache`] holds.
#[derive(Default)]
pub struct Bodies {
    kept: Mutex<VecDeque<(String, Arc<Vec<u8>>)>>,
    /// Where the answer of each fetch under way comes. Who waits for it
    /// subscribes while holding this lock.
    fetching: Mutex<HashMap<String, Arc<watch::Sender<Option<Fetched>>>>>,
    /// The downloads a page prepared, by what they are of and its key.
    prepared: Mutex<VecDeque<(String, Prepared)>>,
}

impl std::ops::Deref for Cache {
    type Target = Bodies;

    fn deref(&self) -> &Bodies {
        &self.0
    }
}

impl Bodies {
    fn kept(&self, key: &str) -> Option<Arc<Vec<u8>>> {
        let mut kept = self.kept.lock().unwrap();
        let at = kept.iter().position(|(k, _)| k == key)?;
        let entry = kept.remove(at)?;
        let body = entry.1.clone();
        kept.push_front(entry);
        Some(body)
    }

    pub(crate) fn keep(&self, key: &str, body: Arc<Vec<u8>>) {
        let mut kept = self.kept.lock().unwrap();
        kept.retain(|(k, _)| k != key);
        kept.push_front((key.to_owned(), body));
        kept.truncate(CACHED_BODIES);
        while kept.len() > 1 && kept.iter().map(|(_, b)| b.len()).sum::<usize>() > CACHED_BYTES {
            kept.pop_back();
        }
    }

    /// Forgets what is kept of the media at `uri` of an account, in every
    /// form it was asked for.
    fn forget_media(&self, account: &str, uri: &MxcUri) {
        let prefix = format!("{account}\n");
        let of = |key: &str| {
            let Some(address) = key.strip_prefix(&prefix) else {
                return false;
            };
            let (path, query) = address
                .split_once('?')
                .map_or((address, None), |(p, q)| (p, Some(q)));
            parse(path, query).is_ok_and(|media| mxc_of(&media.request.source) == uri)
        };
        // A fetch under way still answers who waits, and is not kept.
        self.fetching.lock().unwrap().retain(|k, _| !of(k));
        self.kept.lock().unwrap().retain(|(k, _)| !of(k));
    }

    /// Forgets what is kept of an account's media. A fetch under way still
    /// answers those that wait for it, and is not kept.
    pub(crate) fn forget_account(&self, account: &str) {
        let prefix = format!("{account}\n");
        self.fetching
            .lock()
            .unwrap()
            .retain(|k, _| !k.starts_with(&prefix));
        self.prepared
            .lock()
            .unwrap()
            .retain(|(k, _)| !k.starts_with(&prefix));
        self.kept
            .lock()
            .unwrap()
            .retain(|(k, _)| !k.starts_with(&prefix));
    }
}

impl Cache {
    /// Keeps a download that was started for the browser to take with
    /// [`Self::take_prepared`], for [`PREPARED_LIFE`].
    pub(crate) fn keep_prepared(&self, key: String, download: Prepared) {
        {
            let mut prepared = self.prepared.lock().unwrap();
            prepared.retain(|(k, _)| *k != key);
            prepared.push_back((key.clone(), download));
            while prepared.len() > PREPARED {
                prepared.pop_front();
            }
        }
        let cache = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(PREPARED_LIFE).await;
            drop(cache.take_prepared(&key));
        });
    }

    /// The download prepared at `key`, once.
    pub(crate) fn take_prepared(&self, key: &str) -> Option<Prepared> {
        let mut prepared = self.prepared.lock().unwrap();
        let at = prepared.iter().position(|(k, _)| k == key)?;
        prepared.remove(at).map(|(_, download)| download)
    }

    /// The body at `key`: kept, being fetched, or fetched now with `fetch`.
    async fn get_or_fetch(
        &self,
        key: String,
        fetch: impl FnOnce() -> BoxFuture<'static, Fetched>,
    ) -> Fetched {
        let mut answer = {
            let mut fetching = self.fetching.lock().unwrap();
            if let Some(body) = self.kept(&key) {
                return Ok(body);
            }
            match fetching.get(&key) {
                Some(under_way) => under_way.subscribe(),
                None => {
                    let (sender, answer) = watch::channel(None);
                    let sender = Arc::new(sender);
                    fetching.insert(key.clone(), sender.clone());
                    tokio::spawn(self.clone().run(key, sender, fetch()));
                    answer
                }
            }
        };
        let fetched = answer.wait_for(Option::is_some).await;
        fetched
            .ok()
            .and_then(|fetched| fetched.clone())
            .unwrap_or_else(|| Err((502, "the fetch stopped".to_owned())))
    }

    /// Runs `fetch` until it is done and keeps its body, or stops it once
    /// nobody has waited for it for a while.
    async fn run(
        self,
        key: String,
        answer: Arc<watch::Sender<Option<Fetched>>>,
        fetch: BoxFuture<'static, Fetched>,
    ) {
        let ours = |fetching: &HashMap<_, Arc<_>>| {
            fetching
                .get(&key)
                .is_some_and(|under_way| Arc::ptr_eq(under_way, &answer))
        };
        // Dropped with this task, and with it whatever the fetch holds.
        let mut fetch = AssertUnwindSafe(fetch).catch_unwind();
        let fetched = loop {
            let abandoned = async {
                answer.closed().await;
                tokio::time::sleep(ABANDONED_AFTER).await;
            };
            tokio::select! {
                fetched = &mut fetch => break fetched,
                () = abandoned => {
                    let mut fetching = self.fetching.lock().unwrap();
                    if answer.receiver_count() == 0 {
                        if ours(&fetching) {
                            fetching.remove(&key);
                        }
                        return;
                    }
                }
            }
        };
        let fetched =
            fetched.unwrap_or_else(|_| Err((502, "the file could not be read".to_owned())));
        {
            let mut fetching = self.fetching.lock().unwrap();
            if ours(&fetching) {
                fetching.remove(&key);
                if let Ok(body) = &fetched {
                    self.keep(&key, body.clone());
                }
            }
        }
        answer.send_replace(Some(fetched));
    }

    /// How many bodies of an account are kept.
    #[cfg(test)]
    pub(crate) fn kept_of(&self, account: &str) -> usize {
        let prefix = format!("{account}\n");
        let kept = self.kept.lock().unwrap();
        kept.iter().filter(|(k, _)| k.starts_with(&prefix)).count()
    }
}

pub(crate) fn base(status: u16) -> http::response::Builder {
    Response::builder()
        .status(status)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(
            header::CONTENT_SECURITY_POLICY,
            "default-src 'none'; sandbox",
        )
        .header("cross-origin-resource-policy", "same-origin")
}

pub fn failure(status: u16, message: &str) -> Response<Body> {
    base(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(message.to_owned()))
        .unwrap()
}

fn byte_range(header: &str, len: usize) -> Option<Result<(usize, usize), ()>> {
    media_http::byte_range(header, len, None, false)
}

/// A kept body, for answers that share its memory.
struct Shared(Arc<Vec<u8>>);

impl AsRef<[u8]> for Shared {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}

/// The answer to a body that was found, honoring `Range`: the part asked
/// for, of the memory the body is in. A decrypted body
/// is never stored by the browser's cache, where it would sit on disk in the
/// clear.
fn body_response(body: Bytes, range: Option<&str>, no_store: bool, head: bool) -> Response<Body> {
    let ok = |status: u16| {
        base(status)
            .header(header::CONTENT_TYPE, content_type(&body))
            .header(header::ACCEPT_RANGES, "bytes")
            .header(
                header::CACHE_CONTROL,
                if no_store {
                    "no-store"
                } else {
                    "private, max-age=31536000, immutable"
                },
            )
    };
    let len = body.len();
    let payload = |part: std::ops::Range<usize>| {
        if head {
            Body::empty()
        } else {
            Body::from(body.slice(part))
        }
    };
    match range.and_then(|r| byte_range(r, len)) {
        None => ok(200)
            .header(header::CONTENT_LENGTH, len)
            .body(payload(0..len))
            .unwrap(),
        Some(Ok((start, end))) => ok(206)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
            .header(header::CONTENT_LENGTH, end + 1 - start)
            .body(payload(start..end + 1))
            .unwrap(),
        Some(Err(())) => base(416)
            .header(header::CONTENT_RANGE, format!("bytes */{len}"))
            .body(Body::empty())
            .unwrap(),
    }
}

/// `Content-Disposition` for an attachment named `name`.
fn attachment(name: &str) -> String {
    let name: String = name
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '/' | '\\'))
        .take(240)
        .collect();
    let name = if name.trim().is_empty() {
        "file".to_owned()
    } else {
        name
    };
    let ascii: String = name
        .chars()
        .map(|c| {
            if c.is_ascii() && c != '"' && c != ';' {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!(
        "attachment; filename=\"{ascii}\"; filename*=UTF-8''{}",
        utf8_percent_encode(&name, NON_ALPHANUMERIC)
    )
}

/// Answers a media request: `path` is what follows `/_dirac/media`.
pub async fn respond(
    backend: &Backend,
    cache: &Cache,
    method: &Method,
    path: &str,
    query: Option<&str>,
    range: Option<&str>,
) -> Response<Body> {
    if method != Method::GET && method != Method::HEAD {
        return failure(405, "only GET and HEAD");
    }
    let media = match parse(path, query) {
        Ok(media) => media,
        Err(error) => return failure(400, &error),
    };
    // Nothing is given out for an account that is not signed in here.
    if !backend.may_be_logged_in(&media.account) {
        cache.forget_account(&media.account);
        return failure(403, "not logged in");
    }
    let head = method == Method::HEAD;
    // A download is the user's own, of a message on their screen: the
    // homeserver says whether it still has the file, as it does for the
    // app's window (`host-tauri/src/save.rs`), also when another message
    // with the same file was deleted. Nothing is kept of it here.
    if let Some(name) = &media.download {
        return download(backend, cache, &media, name, path, query, head).await;
    }
    // The media of a message deleted while this server ran are gone, in
    // every form and from every cache: nothing is kept of them in memory,
    // and they are not fetched again.
    if !queued(&media.request.source)
        && !media.pack
        && backend.media_gone(&media.account, &media.request.source, media.owner.as_ref())
    {
        cache.forget_media(&media.account, mxc_of(&media.request.source));
        return failure(GONE, "the message was deleted");
    }
    let decrypted = matches!(media.request.source, MediaSource::Encrypted(_));
    let queued = queued(&media.request.source);
    if media.kept {
        return match backend.kept_media(&media.account, &media.request).await {
            Ok(Some(body)) => body_response(body.into(), range, decrypted || queued, head),
            Ok(None) => failure(404, "not kept here"),
            Err(error) => failure(failure_status(&error), &error.message),
        };
    }
    let note = async |backend: &Backend| {
        if let Some(owner) = &media.owner
            && !queued
        {
            backend
                .note_media_owner(&media.account, &media.request.source, owner)
                .await;
        }
    };
    if let Some(limit) = media.within {
        return match backend
            .media_content_within(&media.account, &media.request, limit, None)
            .await
        {
            Ok(Within::Body(body)) => {
                note(backend).await;
                body_response(body.into(), range, decrypted || queued, head)
            }
            Ok(Within::TooLarge(size)) => {
                let mut answer = failure(TOO_LARGE, "larger than asked for");
                if let Some(size) = size
                    && let Ok(value) = HeaderValue::from_str(&size.to_string())
                {
                    answer.headers_mut().insert("dirac-size", value);
                }
                answer
            }
            Err(error) => failure(failure_status(&error), &error.message),
        };
    }
    let fetch = || {
        let backend = backend.clone();
        let account = media.account.clone();
        let request = media.request.clone();
        let owner = media.owner.clone().filter(|_| !queued);
        async move {
            let fetched = backend
                .media_content(&account, &request)
                .await
                .map(Arc::new)
                .map_err(|error| (failure_status(&error), error.message));
            if fetched.is_ok()
                && let Some(owner) = &owner
            {
                backend
                    .note_media_owner(&account, &request.source, owner)
                    .await;
            }
            fetched
        }
        .boxed()
    };
    // The media of a message deleted meanwhile are neither given out from
    // memory nor kept there again.
    let withdrawn = !queued
        && backend.media_withdrawn(&media.account, &media.request.source, media.owner.as_ref());
    if withdrawn {
        cache.forget_media(&media.account, mxc_of(&media.request.source));
    }
    let fetched = if queued || withdrawn {
        fetch().await
    } else {
        let key = format!("{}\n{}?{}", media.account, path, query.unwrap_or_default());
        cache.get_or_fetch(key, fetch).await
    };
    match fetched {
        Ok(body) => {
            let body = Bytes::from_owner(Shared(body));
            body_response(body, range, decrypted || queued, head)
        }
        Err((status, message)) => failure(status, &message),
    }
}

/// Streams a whole file from the homeserver as an attachment.
async fn download(
    backend: &Backend,
    cache: &Cache,
    media: &MediaUrl,
    name: &str,
    path: &str,
    query: Option<&str>,
    head: bool,
) -> Response<Body> {
    let start = async || -> Result<Prepared, BackendError> {
        let file = backend
            .download(&media.account, &media.request.source, None)
            .await?;
        Prepared::begin(file).await
    };
    // The account first, for `forget_account`; the path names the file.
    let of = format!("{}\n{path}", media.account);
    let refused = |error: &BackendError| failure(failure_status(error), &error.message);
    answer_download(cache, &of, query, name, head, start, refused).await
}

/// Answers a download of what `of` names, which `start` starts: prepared,
/// taken as it was prepared, or started now.
pub(crate) async fn answer_download(
    cache: &Cache,
    of: &str,
    query: Option<&str>,
    name: &str,
    head: bool,
    start: impl AsyncFnOnce() -> Result<Prepared, BackendError>,
    refused: impl Fn(&BackendError) -> Response<Body>,
) -> Response<Body> {
    let key = |value: String| format!("{of}\n{value}");
    if let Some(prepare) = asked(query, "prepare") {
        return match start().await {
            Ok(prepared) => {
                let kind = prepared.picture();
                cache.keep_prepared(key(prepare), prepared);
                let mut answer = base(204).header(header::CACHE_CONTROL, "no-store");
                if let Some(kind) = kind {
                    answer = answer.header("dirac-type", kind);
                }
                answer.body(Body::empty()).unwrap()
            }
            Err(error) => refused(&error),
        };
    }
    let kept = asked(query, "prepared").and_then(|value| cache.take_prepared(&key(value)));
    let prepared = match kept {
        Some(prepared) => prepared,
        None => match start().await {
            Ok(prepared) => prepared,
            Err(error) => return refused(&error),
        },
    };
    stream(prepared, name, head)
}

/// A download as the browser saves it, named `name`.
fn stream(prepared: Prepared, name: &str, head: bool) -> Response<Body> {
    use futures_util::StreamExt;
    let Prepared { file, read, ended } = prepared;
    let mut response = base(200)
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::CONTENT_DISPOSITION, attachment(name))
        .header(header::CACHE_CONTROL, "no-store");
    if head {
        return response.body(Body::empty()).unwrap();
    }
    // Only the homeserver's size, which the file is held to: never the
    // event's, which the sender wrote. A decrypted file is as long as its
    // ciphertext.
    if let Some(length) = file.length() {
        response = response.header(header::CONTENT_LENGTH, length);
    }
    let rest = futures_util::stream::unfold((!ended).then_some(file), |file| async move {
        let mut file = file?;
        match file.next_part().await {
            Ok(Some(part)) => Some((Ok(part), Some(file))),
            Ok(None) => None,
            Err(error) => Some((Err(error.message), None)),
        }
    });
    let read = (!read.is_empty()).then_some(Ok(read));
    let parts = futures_util::stream::iter(read).chain(rest);
    response.body(Body::from_stream(held_back(parts))).unwrap()
}

/// The parts of a download as the browser gets them: each one once the
/// next has come, the last once `parts` ended without failing, which a
/// download does only complete and, encrypted, with its hash matched. A
/// failure fails the body, which makes the browser call the download
/// failed; the part held then is never sent, so the browser never has the
/// whole file of a failed download.
fn held_back<S>(parts: S) -> impl futures_util::Stream<Item = std::io::Result<bytes::Bytes>>
where
    S: futures_util::Stream<Item = Result<Vec<u8>, String>> + Send + 'static,
{
    use futures_util::StreamExt;
    futures_util::stream::unfold(Some((parts.boxed(), None::<Vec<u8>>)), |state| async move {
        let (mut parts, mut held) = state?;
        loop {
            match parts.next().await {
                Some(Ok(part)) => {
                    if let Some(earlier) = held.replace(part) {
                        return Some((Ok(bytes::Bytes::from(earlier)), Some((parts, held))));
                    }
                }
                Some(Err(error)) => {
                    tracing::warn!(%error, "a download stopped");
                    return Some((Err(std::io::Error::other(error)), None));
                }
                None => return held.map(|last| (Ok(bytes::Bytes::from(last)), None)),
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;
    use dirac_core::MediaOwner;
    use matrix_sdk::{media::MediaFormat, ruma::OwnedMxcUri};

    async fn sent(parts: Vec<Result<&str, &str>>) -> (String, Option<String>) {
        use futures_util::StreamExt;
        let parts = parts
            .into_iter()
            .map(|part| part.map(|p| p.as_bytes().to_vec()).map_err(str::to_owned))
            .collect::<Vec<_>>();
        let mut body = std::pin::pin!(held_back(futures_util::stream::iter(parts)));
        let mut got = String::new();
        while let Some(part) = body.next().await {
            match part {
                Ok(bytes) => got.push_str(std::str::from_utf8(&bytes).unwrap()),
                Err(error) => return (got, Some(error.to_string())),
            }
        }
        (got, None)
    }

    #[tokio::test]
    async fn a_download_that_fails_at_the_end_never_arrives_whole() {
        assert_eq!(
            sent(vec![Ok("one "), Ok("two "), Ok("three")]).await,
            ("one two three".to_owned(), None)
        );
        // The hash is checked once the last part came: that part is held.
        assert_eq!(
            sent(vec![
                Ok("one "),
                Ok("two "),
                Ok("three"),
                Err("the hash differs")
            ])
            .await,
            ("one two ".to_owned(), Some("the hash differs".to_owned()))
        );
        assert_eq!(
            sent(vec![Ok("only"), Err("the hash differs")]).await,
            (String::new(), Some("the hash differs".to_owned()))
        );
        assert_eq!(sent(vec![]).await, (String::new(), None));
    }

    /// A fetch that takes the one `store` first, as the media store's
    /// connections are taken, and then waits for `come`.
    fn held_fetch(
        store: &Arc<tokio::sync::Mutex<()>>,
        come: &Arc<tokio::sync::Semaphore>,
    ) -> BoxFuture<'static, Fetched> {
        let (store, come) = (store.clone(), come.clone());
        async move {
            let _held = store.lock_owned().await;
            let _came = come.acquire_owned().await.unwrap();
            Ok(Arc::new(b"pixels".to_vec()))
        }
        .boxed()
    }

    /// What a request for `key` gets, when it is answered at all.
    async fn answered(cache: &Cache, key: &str, fetch: BoxFuture<'static, Fetched>) -> Fetched {
        let request = cache.get_or_fetch(key.to_owned(), || fetch);
        tokio::time::timeout(Duration::from_secs(10), request)
            .await
            .unwrap_or_else(|_| panic!("the request for {key} is never answered"))
    }

    /// A request for `key` that the browser gives up while it is fetched.
    async fn given_up(cache: &Cache, key: &str, fetch: BoxFuture<'static, Fetched>) {
        let request = cache.get_or_fetch(key.to_owned(), || fetch);
        tokio::time::timeout(Duration::from_millis(20), request)
            .await
            .expect_err("the request was answered before it was given up");
    }

    #[tokio::test]
    async fn a_request_given_up_holds_up_no_other() {
        let cache = Cache::default();
        let store = Arc::new(tokio::sync::Mutex::new(()));
        let (never, now) = (
            Arc::new(tokio::sync::Semaphore::new(0)),
            Arc::new(tokio::sync::Semaphore::new(1)),
        );
        // Its file never comes: stopped, it gives the store back.
        given_up(&cache, "closed", held_fetch(&store, &never)).await;
        assert!(
            answered(&cache, "another", held_fetch(&store, &now))
                .await
                .is_ok()
        );
        assert!(
            answered(&cache, "closed", held_fetch(&store, &now))
                .await
                .is_ok()
        );
        assert!(cache.fetching.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_body_that_comes_after_its_request_was_given_up_is_kept_once() {
        let cache = Cache::default();
        let store = Arc::new(tokio::sync::Mutex::new(()));
        let come = Arc::new(tokio::sync::Semaphore::new(0));
        given_up(&cache, "closed", held_fetch(&store, &come)).await;
        come.add_permits(1);
        // The fetch ends by itself: done and kept, or stopped. Nothing of it
        // stays among those under way.
        tokio::time::timeout(Duration::from_secs(10), async {
            while !cache.fetching.lock().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("a finished fetch stays");
        assert!(cache.kept.lock().unwrap().len() <= 1);
        assert!(store.try_lock().is_ok());
    }

    #[tokio::test]
    async fn requests_for_one_file_share_its_fetch() {
        let cache = Cache::default();
        let store = Arc::new(tokio::sync::Mutex::new(()));
        let come = Arc::new(tokio::sync::Semaphore::new(0));
        let open = || async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            come.add_permits(1);
        };
        let second = || panic!("the file is fetched twice");
        let (one, two, ()) = tokio::join!(
            cache.get_or_fetch("file".to_owned(), || held_fetch(&store, &come)),
            cache.get_or_fetch("file".to_owned(), second),
            open()
        );
        assert!(Arc::ptr_eq(&one.unwrap(), &two.unwrap()));
        assert!(cache.get_or_fetch("file".to_owned(), second).await.is_ok());
    }

    #[tokio::test]
    async fn a_fetch_that_panics_is_answered() {
        let cache = Cache::default();
        let broken = async { panic!("broken") }.boxed();
        assert_eq!(answered(&cache, "file", broken).await.unwrap_err().0, 502);
        assert!(cache.fetching.lock().unwrap().is_empty());
    }

    #[test]
    fn addresses_read_as_the_apps_do() {
        let url = parse(
            "/%40a%3Aexample.org/thumbnail/example.org/abc",
            Some("width=96&height=40.4&method=crop"),
        )
        .unwrap();
        assert_eq!(url.account, "@a:example.org");
        assert!(matches!(url.request.format, MediaFormat::Thumbnail(_)));
        let url = parse(
            "/%40a%3Aexample.org/download/example.org/abc",
            Some("download=report%20(1).pdf"),
        )
        .unwrap();
        assert_eq!(url.download.as_deref(), Some("report (1).pdf"));
        assert!(
            parse(
                "/%40a%3Aexample.org/thumbnail/example.org/abc",
                Some("width=1&height=1&download=x")
            )
            .is_err()
        );
        assert!(parse("/%40a%3Aexample.org/sideways/example.org/abc", None).is_err());
        assert!(parse("/only/three/parts", None).is_err());
    }

    #[test]
    fn an_address_names_the_message_its_media_are_shown_for() {
        let path = "/%40a%3Aexample.org/download/example.org/abc";
        let url = parse(path, Some("room=%21pictures%3Aexample.org&event=%24shown")).unwrap();
        assert_eq!(
            url.owner,
            MediaOwner::from_query(Some("!pictures:example.org"), Some("$shown"))
        );
        assert_eq!(url.owner.unwrap().event_id.unwrap().as_str(), "$shown");
        let room = parse(path, Some("room=%21pictures%3Aexample.org")).unwrap();
        assert!(room.owner.is_some_and(|owner| owner.event_id.is_none()));
        assert!(parse(path, None).unwrap().owner.is_none());
        // Not a room: nothing is noted, and the media are still served.
        assert!(
            parse(path, Some("room=pictures&event=%24shown"))
                .unwrap()
                .owner
                .is_none()
        );
    }

    #[test]
    fn the_media_of_a_deleted_message_leave_memory_in_every_form() {
        let cache = Cache::default();
        let body = Arc::new(b"pixels".to_vec());
        for key in [
            "@a:example.org\n/%40a%3Aexample.org/download/example.org/gone?room=%21r%3Aexample.org",
            "@a:example.org\n/%40a%3Aexample.org/thumbnail/example.org/gone?width=96&height=96",
            "@a:example.org\n/%40a%3Aexample.org/download/example.org/kept?",
            "@b:example.org\n/%40b%3Aexample.org/download/example.org/gone?",
        ] {
            cache.keep(key, body.clone());
        }
        cache.forget_media(
            "@a:example.org",
            &OwnedMxcUri::from("mxc://example.org/gone"),
        );
        let kept: Vec<String> = cache
            .kept
            .lock()
            .unwrap()
            .iter()
            .map(|(k, _)| k.clone())
            .collect();
        assert_eq!(kept.len(), 2, "{kept:?}");
        assert!(kept.iter().any(|k| k.ends_with("/kept?")));
        assert!(kept.iter().any(|k| k.starts_with("@b:example.org")));
    }

    /// What was fetched before an account's media were forgotten is not kept
    /// when it comes; what is asked for after is.
    #[tokio::test]
    async fn a_fetch_under_way_is_not_kept_once_its_account_is_forgotten() {
        let cache = Arc::new(Cache::default());
        let key = "@a:example.org\n/%40a%3Aexample.org/download/example.org/x?".to_owned();
        cache.keep("@b:example.org\n/other?", Arc::new(vec![0]));
        let (send, body) = tokio::sync::oneshot::channel::<Vec<u8>>();
        let early = {
            let (cache, key) = (cache.clone(), key.clone());
            tokio::spawn(async move {
                cache
                    .get_or_fetch(key, || async { Ok(Arc::new(body.await.unwrap())) }.boxed())
                    .await
            })
        };
        while cache.fetching.lock().unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
        cache.forget_account("@a:example.org");
        send.send(b"early".to_vec()).unwrap();
        assert_eq!(*early.await.unwrap().unwrap(), b"early");
        assert_eq!(cache.kept_of("@a:example.org"), 0);
        let later = cache
            .get_or_fetch(key, || async { Ok(Arc::new(b"later".to_vec())) }.boxed())
            .await;
        assert_eq!(*later.unwrap(), b"later");
        assert_eq!(cache.kept_of("@a:example.org"), 1);
        assert_eq!(cache.kept_of("@b:example.org"), 1);
    }

    #[test]
    fn ranges_cut_the_body() {
        let body = b"0123456789";
        assert_eq!(byte_range("bytes=2-4", 10), Some(Ok((2, 4))));
        assert_eq!(byte_range("bytes=-3", 10), Some(Ok((7, 9))));
        assert_eq!(byte_range("bytes=8-", 10), Some(Ok((8, 9))));
        assert_eq!(byte_range("bytes=10-", 10), Some(Err(())));
        let answer = body_response(body.as_slice().into(), Some("bytes=2-4"), false, false);
        assert_eq!(answer.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(answer.headers()["content-range"], "bytes 2-4/10");
        assert_eq!(answer.headers()["content-type"], "application/octet-stream");
        assert_eq!(
            answer.headers()["content-security-policy"],
            "default-src 'none'; sandbox"
        );
    }

    /// However many requests come for a kept file, it is in memory once.
    #[tokio::test]
    async fn answers_share_the_memory_of_a_kept_body() {
        let kept = Arc::new(vec![7u8; 100_000]);
        for (range, from, length) in [
            (None, 0, 100_000),
            (Some("bytes=0-"), 0, 100_000),
            (Some("bytes=500-999"), 500, 500),
        ] {
            let body = Bytes::from_owner(Shared(kept.clone()));
            let answer = body_response(body, range, false, false);
            let sent = axum::body::to_bytes(answer.into_body(), usize::MAX);
            let sent = sent.await.unwrap();
            assert_eq!(sent.len(), length);
            assert_eq!(sent.as_ptr(), kept[from..].as_ptr(), "{range:?}");
        }
        assert_eq!(Arc::strong_count(&kept), 1);
    }

    #[test]
    fn only_pictures_sound_and_video_say_what_they_are() {
        let png = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
        assert_eq!(content_type(&png), "image/png");
        assert_eq!(
            content_type(b"<html><script>alert(1)</script>"),
            "application/octet-stream"
        );
    }

    #[test]
    fn attachment_names_stay_names() {
        let value = attachment("../evil\"; x=1\r\n.pdf");
        assert!(!value.contains('\r') && !value.contains('/'));
        assert!(value.starts_with("attachment; filename=\""));
        assert!(attachment("").contains("filename=\"file\""));
        assert!(attachment("café.txt").contains("filename*=UTF-8''caf%C3%A9%2Etxt"));
    }
}
