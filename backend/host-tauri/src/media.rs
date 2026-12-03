//! The `dirac-media` scheme: Matrix media by URL, for `<img>`, `<video>`
//! and `fetch` in the window.
//!
//! ```text
//! <base>/<account>/download/<server>/<media ID>
//! <base>/<account>/thumbnail/<server>/<media ID>?width=96&height=96&method=crop&animated=true
//! <base>/<account>/encrypted/<server>/<media ID>?file=<the event's `file`, as base64url JSON>
//! <base>/share/<ID>
//! ```
//!
//! `<base>` is `dirac-media://localhost` where the webview takes custom
//! schemes as they are, and `http://dirac-media.localhost` on Windows and
//! Android. `<account>` is the MXID, percent-encoded. Encrypted media comes
//! back decrypted. `share/<ID>` is a file shared to the Android app, from
//! the copy the share target made of it ([`shared_file`]). The answer honors
//! a `Range` header, which video needs to seek.

use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    sync::{Arc, Mutex},
    time::Duration,
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use dirac_core::{
    Backend, Within,
    protocol::{BackendError, ErrorCode},
};
use matrix_sdk::{
    media::{MediaFormat, MediaRequestParameters, MediaThumbnailSettings},
    ruma::{
        OwnedMxcUri, UInt,
        events::room::{EncryptedFile, MediaSource},
        media::Method,
    },
};
use percent_encoding::percent_decode_str;
use tauri::http::{Request, Response, header};

/// Bodies kept in memory for the requests that come in a row for one
/// file, as a video's do while it plays and seeks.
const CACHED_BODIES: usize = 4;
/// At most this many bytes are kept in all among those bodies.
const CACHED_BYTES: usize = 256 * 1024 * 1024;
/// Bodies larger than this are kept apart, the latest one only. The SDK's
/// media cache keeps files up to this size, so a smaller body that drops out
/// of the few kept here comes back quickly; a larger one is fetched from the
/// homeserver again, and a video that plays asks for it over and over.
const LARGE_BODY: usize = 20 * 1024 * 1024;
/// How long an answer may take where the webview gives up on it. Android's
/// webview waits for a custom scheme's answer on a thread of its own; when
/// none has come after 30 s, wry hands it no answer at all and the webview
/// asks the network for the address instead, which fails with no retry.
/// Answering well before that keeps the webview's thread free and lets the
/// page ask again for a file that is still being fetched.
pub(crate) const ANSWER_WITHIN: Option<Duration> = if cfg!(target_os = "android") {
    Some(Duration::from_secs(8))
} else {
    None
};
/// Whether the webview cuts the asked-for range out of the answer itself.
/// Android's does: it skips to the first byte of the range it reads from the
/// request, in whatever body it is given (see [`body_response`]).
const WEBVIEW_SKIPS_TO_RANGE: bool = cfg!(target_os = "android");
/// What a request that came too early is told to wait before asking again.
const RETRY_AFTER_SECONDS: u64 = 1;
/// The most one answer to a range request carries. Players ask for the
/// rest of the file (`bytes=N-`) and take less, asking again for what they
/// still need; every answer is copied whole into the webview (on Android
/// into the Java heap), so it stays small whatever the file's size. A range
/// of the last bytes is cut only on Android (see [`byte_range`]).
const MAX_RANGE: usize = 4 * 1024 * 1024;

/// The largest body answered whole, where the webview copies every answer
/// into one array on the Java heap (Android: wry's `Rust.handleRequest`).
/// A request without `Range` for a larger body is refused with
/// [`WHOLE_REFUSED`], and the page asks for it in ranges, of [`MAX_RANGE`]
/// each (`fetchNative` in `mediaClient.ts`). A 500 MB file asked for whole
/// ended the app with an `OutOfMemoryError`.
const WHOLE_LIMIT: Option<usize> = if cfg!(target_os = "android") {
    Some(32 * 1024 * 1024)
} else {
    None
};
/// The status of that refusal.
const WHOLE_REFUSED: u16 = 413;

type Body = Arc<Vec<u8>>;

/// A body, or the status and message to fail with.
type Fetched = Result<Body, (u16, String)>;

/// The last few bodies served, by URL, and the fetches under way.
///
/// A body larger than [`LARGE_BODY`] is kept on its own, the latest one
/// only: a long video asks for one range after another while it plays, and
/// each would otherwise download the whole file again.
#[derive(Default)]
pub(crate) struct Cache {
    entries: Mutex<VecDeque<(String, Body)>>,
    large: Mutex<Option<(String, Body)>>,
    /// Requests for a file that is already being fetched wait for that
    /// fetch instead of starting their own.
    pending: Mutex<HashMap<String, Arc<tokio::sync::OnceCell<Fetched>>>>,
}

impl Cache {
    pub(crate) fn get(&self, key: &str) -> Option<Body> {
        if let Some((k, body)) = &*self.large.lock().unwrap()
            && k == key
        {
            return Some(body.clone());
        }
        let mut entries = self.entries.lock().unwrap();
        let index = entries.iter().position(|(k, _)| k == key)?;
        let entry = entries.remove(index)?;
        let body = entry.1.clone();
        entries.push_front(entry);
        Some(body)
    }

    /// The body at `key`: kept, being fetched, or fetched now with `fetch`.
    async fn get_or_fetch<F, Fut>(&self, key: &str, fetch: F) -> Fetched
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Fetched>,
    {
        if let Some(body) = self.get(key) {
            return Ok(body);
        }
        let cell = self
            .pending
            .lock()
            .unwrap()
            .entry(key.to_owned())
            .or_default()
            .clone();
        let fetched = cell.get_or_init(fetch).await.clone();
        {
            // Whoever gets here first puts the body away; a request that
            // comes later finds it kept, or fetches again after a failure.
            let mut pending = self.pending.lock().unwrap();
            if pending.get(key).is_some_and(|c| Arc::ptr_eq(c, &cell)) {
                pending.remove(key);
                if let Ok(body) = &fetched {
                    self.put(key.to_owned(), body.clone());
                }
            }
        }
        fetched
    }

    /// Forgets the bodies of an account (named as in a media address).
    fn forget_account(&self, account: &str) {
        let of = |key: &str| {
            let path = key.split('?').next().unwrap_or_default();
            parse(path, None).is_ok_and(|media| media.account == account)
                || path
                    .trim_start_matches('/')
                    .split('/')
                    .next()
                    .is_some_and(|first| percent_decode_str(first).decode_utf8_lossy() == account)
        };
        self.entries.lock().unwrap().retain(|(k, _)| !of(k));
        let mut large = self.large.lock().unwrap();
        if large.as_ref().is_some_and(|(k, _)| of(k)) {
            *large = None;
        }
    }

    fn put(&self, key: String, body: Body) {
        if body.len() > LARGE_BODY {
            *self.large.lock().unwrap() = Some((key, body));
            return;
        }
        let mut entries = self.entries.lock().unwrap();
        entries.retain(|(k, _)| *k != key);
        entries.push_front((key, body));
        entries.truncate(CACHED_BODIES);
        // The oldest go until the rest fit.
        while entries.iter().map(|(_, b)| b.len()).sum::<usize>() > CACHED_BYTES {
            entries.pop_back();
        }
    }
}

/// What a media URL asks for.
#[derive(Debug)]
pub(crate) struct MediaUrl {
    pub account: String,
    pub request: MediaRequestParameters,
}

fn query_pairs(query: &str) -> impl Iterator<Item = (String, String)> + '_ {
    query.split('&').filter(|p| !p.is_empty()).map(|pair| {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let decode = |s: &str| {
            percent_decode_str(&s.replace('+', " "))
                .decode_utf8_lossy()
                .into_owned()
        };
        (decode(key), decode(value))
    })
}

fn dimension(value: Option<&String>) -> Result<UInt, String> {
    let value = value.ok_or("a thumbnail needs a width and a height")?;
    let number: f64 = value
        .parse()
        .map_err(|_| format!("not a dimension: {value}"))?;
    UInt::new(number.round().max(1.0) as u64).ok_or_else(|| format!("not a dimension: {value}"))
}

/// Reads a media URL. Only its path and query matter, so the form the
/// platform gives the scheme does not.
pub(crate) fn parse(path: &str, query: Option<&str>) -> Result<MediaUrl, String> {
    let segments: Vec<String> = path
        .trim_start_matches('/')
        .split('/')
        .map(|s| percent_decode_str(s).decode_utf8_lossy().into_owned())
        .collect();
    let [account, kind, server, media_id] = segments.as_slice() else {
        return Err(format!("not a media address: {path}"));
    };
    if account.is_empty() || server.is_empty() || media_id.is_empty() {
        return Err(format!("not a media address: {path}"));
    }
    let mxc = OwnedMxcUri::from(format!("mxc://{server}/{media_id}"));
    if !mxc.is_valid() {
        return Err(format!("not a valid mxc address: {mxc}"));
    }
    let params: std::collections::HashMap<String, String> =
        query_pairs(query.unwrap_or_default()).collect();

    let request = match kind.as_str() {
        "download" => MediaRequestParameters {
            source: MediaSource::Plain(mxc),
            format: MediaFormat::File,
        },
        "thumbnail" => {
            let method = match params.get("method").map(String::as_str) {
                Some("crop") => Method::Crop,
                None | Some("scale") => Method::Scale,
                Some(other) => return Err(format!("unknown resize method {other}")),
            };
            let mut settings = MediaThumbnailSettings::with_method(
                method,
                dimension(params.get("width"))?,
                dimension(params.get("height"))?,
            );
            settings.animated = params.get("animated").is_some_and(|v| v == "true");
            MediaRequestParameters {
                source: MediaSource::Plain(mxc),
                format: MediaFormat::Thumbnail(settings),
            }
        }
        "encrypted" => {
            let file = params.get("file").ok_or("encrypted media needs its file")?;
            let json = URL_SAFE_NO_PAD
                .decode(file.trim_end_matches('='))
                .map_err(|e| format!("the file is not base64url: {e}"))?;
            let file: EncryptedFile = serde_json::from_slice(&json)
                .map_err(|e| format!("the file is not an encrypted file: {e}"))?;
            // The address in the path is what the cache knows the file by;
            // it has to be the one the key belongs to.
            if file.url != mxc {
                return Err("the file belongs to another address".to_owned());
            }
            MediaRequestParameters {
                source: MediaSource::Encrypted(Box::new(file)),
                format: MediaFormat::File,
            }
        }
        other => return Err(format!("unknown kind of media {other}")),
    };
    Ok(MediaUrl {
        account: account.clone(),
        request,
    })
}

/// The media type to answer with. Only pictures, sound and video say what
/// they are: anything else is plain bytes, never a page or a script.
fn content_type(body: &[u8]) -> &'static str {
    playable_type(body).unwrap_or("application/octet-stream")
}

/// The media type of a picture, a sound or a video, read from its first
/// bytes; `None` for anything else.
pub(crate) fn playable_type(body: &[u8]) -> Option<&'static str> {
    infer::get(body)
        .filter(|kind| {
            matches!(
                kind.matcher_type(),
                infer::MatcherType::Image | infer::MatcherType::Video | infer::MatcherType::Audio
            )
        })
        .map(|kind| kind.mime_type())
}

/// The first byte range of a `Range` header, clamped to the body. A range
/// that starts at a byte is cut to [`MAX_RANGE`]; a range of the last `n`
/// bytes starts where they start, and is cut the same way only when
/// `cap_suffix` (see [`answer_body`]). Numbers are read as 64-bit, like the
/// webview reads them, whatever the width of `usize`.
fn byte_range(header: &str, len: usize, cap_suffix: bool) -> Option<Result<(usize, usize), ()>> {
    let spec = header.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start, end) = first.split_once('-')?;
    if len == 0 {
        return Some(Err(()));
    }
    let total = len as u64;
    let last = total - 1;
    let max = MAX_RANGE as u64;
    let (start, end) = match (start.trim(), end.trim()) {
        ("", "") => return Some(Err(())),
        // The last `n` bytes.
        ("", suffix) => {
            let n: u64 = suffix.parse().ok()?;
            if n == 0 {
                return Some(Err(()));
            }
            let start = total.saturating_sub(n);
            (
                start,
                if cap_suffix {
                    last.min(start + max - 1)
                } else {
                    last
                },
            )
        }
        (start, end) => {
            let start: u64 = start.parse().ok()?;
            let end: u64 = if end.is_empty() {
                last
            } else {
                end.parse::<u64>().ok()?.min(last)
            };
            if start > end || start >= total {
                return Some(Err(()));
            }
            (start, end.min(start + max - 1))
        }
    };
    // Both are below `len` now, so they fit.
    Some(Ok((start as usize, end as usize)))
}

/// Whether a `Range` value is one of the forms whose answer reaches the page
/// as it is on Android: `bytes=N-` and `bytes=N-M`, which wry recognizes
/// (its pattern `bytes=\d+-\d*`, on the trimmed value) and keeps the
/// webview's skip off the body of, and `bytes=-N`, for which the webview
/// counts back from the end of the body it is given.
fn exact_range_form(header: &str) -> bool {
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let Some((start, end)) = header
        .trim()
        .strip_prefix("bytes=")
        .and_then(|spec| spec.split_once('-'))
    else {
        return false;
    };
    (digits(start) && (end.is_empty() || digits(end))) || (start.is_empty() && digits(end))
}

/// The webview whose page may read what the scheme serves: the app's own
/// window. Any other (the single sign-on window, with a page of the
/// homeserver's or a provider's in it) is refused before anything of an
/// account is touched.
pub(crate) const MAIN_WEBVIEW: &str = "main";

/// The origin of a page, as a browser names it in `Origin`. The app's own
/// schemes (`tauri://localhost`) have no origin the URL standard knows of,
/// so it is put together here.
pub(crate) fn origin_of(url: &tauri::Url) -> Option<String> {
    let host = url.host_str()?;
    Some(match url.port() {
        Some(port) => format!("{}://{host}:{port}", url.scheme()),
        None => format!("{}://{host}", url.scheme()),
    })
}

/// Where the app's own page is, as Tauri itself puts its address together
/// for the main window: the origins its page may have, fixed when the app
/// starts. A page the window was led to afterwards, anywhere else, is not
/// the app's and gets nothing.
pub(crate) struct AppOrigins(pub(crate) Vec<String>);

/// How the app was built, for [`app_origins`].
#[derive(Clone, Copy)]
pub(crate) struct Build {
    /// A development build (`tauri::is_dev`).
    pub(crate) dev: bool,
    /// A development build on a phone, where Tauri serves a dev server on
    /// the local network through its own scheme.
    pub(crate) proxied_dev_server: bool,
    /// Whether the app's own scheme is reached over `https` where it is
    /// reached over HTTP at all (Windows, Android).
    pub(crate) https: bool,
}

/// The origin of Tauri's own scheme on this platform.
fn own_scheme_origin(https: bool) -> String {
    if cfg!(windows) || cfg!(target_os = "android") {
        let http = if https { "https" } else { "http" };
        format!("{http}://tauri.localhost")
    } else {
        "tauri://localhost".to_owned()
    }
}

fn on_local_network(url: &tauri::Url) -> bool {
    url.host_str().is_some_and(|host| {
        host == "localhost"
            || host
                .trim_start_matches('[')
                .trim_end_matches(']')
                .parse::<std::net::IpAddr>()
                .is_ok()
    })
}

/// The origins the main window's page may have: from the window's
/// configured address, and for a page of the app's own, the dev server in a
/// development build, the URL the app is served from in a build that names
/// one, or Tauri's own scheme.
pub(crate) fn app_origins(
    window: &tauri::utils::config::WebviewUrl,
    dev_url: Option<&tauri::Url>,
    frontend_url: Option<&tauri::Url>,
    build: Build,
) -> Vec<String> {
    use tauri::utils::config::WebviewUrl;
    let app_url = if build.dev { dev_url } else { frontend_url };
    let mut origins = Vec::new();
    let mut served = |url: &tauri::Url| {
        // A phone's development build may show a dev server's page through
        // the app's own scheme; which one depends on whether Tauri counts
        // it as the app's, so both are the app's.
        if build.proxied_dev_server && on_local_network(url) {
            origins.push(own_scheme_origin(build.https));
        }
        origins.extend(origin_of(url));
    };
    match window {
        WebviewUrl::App(_) => match app_url {
            Some(url) => served(url),
            None => origins.push(own_scheme_origin(build.https)),
        },
        WebviewUrl::External(url) => served(url),
        WebviewUrl::CustomProtocol(url) => origins.extend(origin_of(url)),
        _ => {}
    }
    origins.dedup();
    origins
}

/// Whether the webview that asked may have an answer: the origin of the
/// app's page it may have it at, or the refusal to give it instead.
pub(crate) fn allowed(
    label: &str,
    page: Option<&tauri::Url>,
    app: &[String],
) -> Result<String, (u16, &'static str)> {
    if label != MAIN_WEBVIEW {
        return Err((403, "only the app's own window can load media"));
    }
    let origin = page
        .and_then(origin_of)
        .ok_or((503, "the app's window has no page yet"))?;
    if app.contains(&origin) {
        Ok(origin)
    } else {
        Err((403, "the app's window shows a page that is not the app's"))
    }
}

/// Lets the app's page, at `origin`, read the answer: its origin differs
/// from the scheme's.
pub(crate) fn for_origin(mut response: Response<Vec<u8>>, origin: &str) -> Response<Vec<u8>> {
    if let Ok(value) = tauri::http::HeaderValue::from_str(origin) {
        response
            .headers_mut()
            .insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, value);
        response.headers_mut().insert(
            header::VARY,
            tauri::http::HeaderValue::from_static("Origin"),
        );
    }
    response
}

fn base(status: u16) -> tauri::http::response::Builder {
    Response::builder()
        .status(status)
        .header(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            "Content-Length, Content-Range, Retry-After, Dirac-Size",
        )
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(
            header::CONTENT_SECURITY_POLICY,
            "default-src 'none'; sandbox",
        )
}

pub(crate) fn failure(status: u16, message: &str) -> Response<Vec<u8>> {
    base(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(message.as_bytes().to_vec())
        .unwrap()
}

/// The status the scheme answers a failed fetch with.
fn failure_status(error: &BackendError) -> u16 {
    match error.matrix.as_ref().map(|m| m.status) {
        Some(401 | 403) => 403,
        Some(429) => 429,
        // The homeserver refused: it has no such media, or none it will
        // give. Continuwuity answers a missing ID with 400 M_UNKNOWN.
        Some(400..500) => 404,
        _ if error.code == ErrorCode::NotFound => 404,
        _ => 502,
    }
}

/// The answer to a body that was found, honoring `Range`. A decrypted body
/// is never stored by the webview's cache, where it would sit on disk in
/// the clear.
///
/// The body of a range answer is the range alone, on every platform.
/// Android's webview reads the request's `Range` itself (more leniently than
/// anyone else: any case, spaces anywhere) and skips to that range's first
/// byte in the body it is given. wry (0.57.1 and later) puts that many bytes
/// in front of a `206` body, without ever reading them out, only for the
/// forms of [`exact_range_form`]. On Android any other `Range` is therefore
/// refused with an empty 416: whatever the webview makes of the value, an
/// empty body either fails the request or reaches the page as the refusal,
/// never as other bytes than the ones asked for.
pub(crate) fn body_response(
    body: &[u8],
    range: Option<&str>,
    decrypted: bool,
) -> Response<Vec<u8>> {
    answer_body(body, range, decrypted, WEBVIEW_SKIPS_TO_RANGE)
}

/// [`body_response`], for a webview that does or does not skip to the
/// range itself.
fn answer_body(
    body: &[u8],
    range: Option<&str>,
    decrypted: bool,
    webview_skips: bool,
) -> Response<Vec<u8>> {
    answer(
        body.len(),
        content_type(body),
        range,
        decrypted,
        webview_skips,
        |start, end| Ok(body[start..end].to_vec()),
    )
}

/// The answer to a file of `len` bytes, of media type `kind`, honoring
/// `Range` as [`body_response`] says. Only the bytes answered are read, by
/// `read(start, end)` (`end` exclusive): the whole file, or the range.
fn answer(
    len: usize,
    kind: &'static str,
    range: Option<&str>,
    no_store: bool,
    webview_skips: bool,
    read: impl FnOnce(usize, usize) -> std::io::Result<Vec<u8>>,
) -> Response<Vec<u8>> {
    let ok = |status: u16| {
        base(status)
            .header(header::CONTENT_TYPE, kind)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(
                header::CACHE_CONTROL,
                if no_store {
                    "no-store"
                } else {
                    // What an address holds never changes.
                    "private, max-age=31536000, immutable"
                },
            )
    };
    let range = match range {
        None => None,
        Some(r) if webview_skips && !exact_range_form(r) => Some(Err(())),
        // An exact form that does not parse (a number too large).
        Some(r) if webview_skips => Some(byte_range(r, len, true).unwrap_or(Err(()))),
        Some(r) => byte_range(r, len, false),
    };
    let unreadable =
        |error: std::io::Error| failure(500, &format!("the file could not be read: {error}"));
    match range {
        None => match read(0, len) {
            Ok(body) => ok(200).body(body).unwrap(),
            Err(error) => unreadable(error),
        },
        Some(Ok((start, end))) => match read(start, end + 1) {
            Ok(body) => ok(206)
                .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
                .body(body)
                .unwrap(),
            Err(error) => unreadable(error),
        },
        Some(Err(())) => base(416)
            .header(header::CONTENT_RANGE, format!("bytes */{len}"))
            .body(Vec::new())
            .unwrap(),
    }
}

/// How many first bytes of a shared file say what it is.
const SNIFFED: usize = 8 * 1024;

/// A file shared to the app, from its copy at `path` (`<base>/share/<ID>`),
/// for the page's preview of it and for what it reads of it before sending:
/// never the whole of a large file, only the range asked for is read from
/// disk, as [`body_response`] answers a body. Only pictures, sound and video
/// say what they are; the webview keeps none of it.
pub(crate) fn shared_file(
    path: &std::path::Path,
    head: bool,
    range: Option<&str>,
) -> Response<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(_) => return failure(404, "the shared file is gone"),
    };
    let len = match file.metadata().map(|meta| usize::try_from(meta.len())) {
        Ok(Ok(len)) => len,
        Ok(Err(_)) => return too_large(None),
        Err(error) => return failure(500, &format!("the file could not be read: {error}")),
    };
    let mut sniffed = Vec::with_capacity(SNIFFED.min(len));
    if let Err(error) = (&mut file).take(SNIFFED as u64).read_to_end(&mut sniffed) {
        return failure(500, &format!("the file could not be read: {error}"));
    }
    if refuses_whole(head, range, len, WHOLE_LIMIT) {
        return too_large(Some(len as u64));
    }
    let whole_head = head && range.is_none();
    let response = answer(
        len,
        content_type(&sniffed),
        range,
        true,
        WEBVIEW_SKIPS_TO_RANGE,
        |start, end| {
            if whole_head {
                return Ok(Vec::new());
            }
            let mut body = vec![0; end - start];
            file.seek(SeekFrom::Start(start as u64))?;
            file.read_exact(&mut body)?;
            Ok(body)
        },
    );
    head_or_get(head, response, WEBVIEW_SKIPS_TO_RANGE)
}

/// Waits for `work` to answer, at most `within`. An answer that is not ready
/// by then is a 503 that says when to ask again; the work goes on, and keeps
/// the body it fetches for that next request.
pub(crate) async fn in_time<F>(work: F, within: Option<Duration>) -> Response<Vec<u8>>
where
    F: Future<Output = Response<Vec<u8>>> + Send + 'static,
{
    let Some(within) = within else {
        return work.await;
    };
    let mut work = tokio::spawn(work);
    match tokio::time::timeout(within, &mut work).await {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => failure(500, &format!("serving media failed: {error}")),
        Err(_) => {
            let mut response = failure(503, "still fetching; ask again");
            response.headers_mut().insert(
                header::RETRY_AFTER,
                header::HeaderValue::from(RETRY_AFTER_SECONDS),
            );
            response
        }
    }
}

/// The answer to a `HEAD` carries no body, except a range answer where the
/// webview skips to the range: the webview checks the range against the body
/// before it reads anything, and an empty one fails the request.
fn head_or_get(
    head: bool,
    mut response: Response<Vec<u8>>,
    webview_skips: bool,
) -> Response<Vec<u8>> {
    if head && !(webview_skips && response.status() == 206) {
        response.body_mut().clear();
    }
    response
}

/// The server name of the addresses the SDK's send queue gives the files
/// of attachments it has not uploaded yet.
const QUEUED_MEDIA_SERVER: &str = "send-queue.localhost";

/// Whether this is the file of an attachment the send queue holds.
fn queued_media(source: &MediaSource) -> bool {
    matches!(
        source,
        MediaSource::Plain(mxc)
            if mxc.server_name().is_ok_and(|server| server.as_str() == QUEUED_MEDIA_SERVER)
    )
}

/// The answer to a request that reads nothing: the preflight of a `fetch`
/// with `Range`, or a method other than `GET` and `HEAD`.
pub(crate) fn not_a_read(method: &tauri::http::Method) -> Option<Response<Vec<u8>>> {
    if method == tauri::http::Method::OPTIONS {
        return Some(
            base(204)
                .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD")
                .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range")
                .body(Vec::new())
                .unwrap(),
        );
    }
    if method != tauri::http::Method::GET && method != tauri::http::Method::HEAD {
        return Some(failure(405, "only GET"));
    }
    None
}

pub(crate) async fn respond(
    backend: &Backend,
    cache: &Cache,
    request: &Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let method = request.method();
    if let Some(answer) = not_a_read(method) {
        return answer;
    }
    let uri = request.uri();
    let key = uri.path_and_query().map(|p| p.as_str()).unwrap_or("");
    let range = request
        .headers()
        .get(header::RANGE)
        // A value that is not text is still a `Range` the webview may act on.
        .map(|v| v.to_str().unwrap_or(""));

    let media = match parse(uri.path(), uri.query()) {
        Ok(media) => media,
        Err(error) => return failure(400, &error),
    };
    // What is kept here for an account that logged out is not given out.
    if !backend.may_be_logged_in(&media.account) {
        cache.forget_account(&media.account);
        return failure(403, "not logged in");
    }
    let decrypted = matches!(media.request.source, MediaSource::Encrypted(_));
    let head = method == tauri::http::Method::HEAD;
    // The file of an unsent attachment, from the send queue. It is the
    // queue's for as long as it is queued, and gone once the upload is done
    // or cancelled: it is neither kept in the shared cache nor by the
    // webview's.
    let queued = queued_media(&media.request.source);
    // Where a whole answer must stay small, a whole file is fetched only if
    // it is small enough to be answered, and not read past that otherwise.
    if let Some(limit) = WHOLE_LIMIT
        && !head
        && !queued
        && range.is_none()
        && matches!(media.request.format, MediaFormat::File)
        && cache.get(key).is_none()
    {
        match backend
            .media_content_within(&media.account, &media.request, limit as u64)
            .await
        {
            Ok(Within::Body(body)) => cache.put(key.to_owned(), Arc::new(body)),
            Ok(Within::TooLarge(size)) => return too_large(size),
            Err(error) => return failure(failure_status(&error), &error.message),
        }
    }
    let fetch = || async {
        backend
            .media_content(&media.account, &media.request)
            .await
            .map(Arc::new)
            .map_err(|error| (failure_status(&error), error.message))
    };
    let fetched = if queued {
        fetch().await
    } else {
        cache.get_or_fetch(key, fetch).await
    };
    let body = match fetched {
        Ok(body) => body,
        Err((status, message)) => return failure(status, &message),
    };
    let response = if refuses_whole(head, range, body.len(), WHOLE_LIMIT) {
        too_large(Some(body.len() as u64))
    } else {
        head_or_get(
            head,
            body_response(&body, range, decrypted || queued),
            WEBVIEW_SKIPS_TO_RANGE,
        )
    };
    tracing::debug!(
        %method,
        path = uri.path(),
        range,
        status = response.status().as_u16(),
        length = response.body().len(),
        content_type = ?response.headers().get(header::CONTENT_TYPE),
        "served media"
    );
    response
}

/// The refusal of a whole file too large to answer at once, with its size
/// when known (`Dirac-Size`), so the page can tell whether to ask for it in
/// ranges at all.
fn too_large(size: Option<u64>) -> Response<Vec<u8>> {
    let mut response = failure(WHOLE_REFUSED, "too large to answer at once; ask for ranges");
    if let Some(size) = size {
        response.headers_mut().insert(
            header::HeaderName::from_static("dirac-size"),
            header::HeaderValue::from(size),
        );
    }
    response
}

/// Whether a request for a body of `len` bytes is refused for asking for it
/// whole where answers must stay below `limit` ([`WHOLE_LIMIT`]).
fn refuses_whole(head: bool, range: Option<&str>, len: usize, limit: Option<usize>) -> bool {
    !head && range.is_none() && limit.is_some_and(|limit| len > limit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_shared_file_is_read_from_its_copy_a_range_at_a_time() {
        let dir = std::env::temp_dir().join(format!("dirac-share-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("7d1e");
        // A picture's first bytes, then more than one answer carries.
        let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        bytes.extend((0..MAX_RANGE + 5000).map(|i| (i % 251) as u8));
        std::fs::write(&path, &bytes).unwrap();
        let len = bytes.len();
        let text = |response: &Response<Vec<u8>>, name: header::HeaderName| {
            response.headers()[name].to_str().unwrap().to_owned()
        };

        // A range is read alone, says what the file is, and is kept by no
        // cache.
        let ranged = shared_file(&path, false, Some("bytes=100-199"));
        assert_eq!(ranged.status(), 206);
        assert_eq!(ranged.body()[..], bytes[100..200]);
        assert_eq!(
            text(&ranged, header::CONTENT_RANGE),
            format!("bytes 100-199/{len}")
        );
        assert_eq!(text(&ranged, header::CONTENT_TYPE), "image/png");
        assert_eq!(text(&ranged, header::CACHE_CONTROL), "no-store");
        // The rest of the file comes one answer's worth at a time.
        let rest = shared_file(&path, false, Some("bytes=0-"));
        assert_eq!(rest.status(), 206);
        assert_eq!(rest.body()[..], bytes[..MAX_RANGE]);
        // Asked for whole, it is answered whole only where the webview can
        // take it; elsewhere it is refused, with its size, for ranges.
        let whole = shared_file(&path, false, None);
        match WHOLE_LIMIT {
            Some(limit) if len > limit => {
                assert_eq!(whole.status(), WHOLE_REFUSED);
                assert_eq!(
                    text(&whole, header::HeaderName::from_static("dirac-size")),
                    len.to_string()
                );
            }
            _ => {
                assert_eq!(whole.status(), 200);
                assert_eq!(whole.body()[..], bytes[..]);
            }
        }
        // HEAD reads nothing.
        let head = shared_file(&path, true, None);
        assert_eq!(head.status(), 200);
        assert!(head.body().is_empty());
        // A file that is not a picture, a sound or a video says nothing of
        // what it is.
        let other = dir.join("8e2f");
        std::fs::write(&other, b"<html><script>alert(1)</script>").unwrap();
        let page = shared_file(&other, false, Some("bytes=0-9"));
        assert_eq!(
            text(&page, header::CONTENT_TYPE),
            "application/octet-stream"
        );
        // A copy that is gone is not found.
        std::fs::remove_file(&path).unwrap();
        assert_eq!(shared_file(&path, false, Some("bytes=0-9")).status(), 404);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_large_body_is_never_answered_whole_where_the_heap_is_small() {
        let limit = Some(1000);
        assert!(refuses_whole(false, None, 1001, limit));
        assert!(!refuses_whole(false, None, 1000, limit));
        // Ranges and HEAD are answered, and nothing is refused elsewhere.
        assert!(!refuses_whole(false, Some("bytes=0-"), 1001, limit));
        assert!(!refuses_whole(true, None, 1001, limit));
        assert!(!refuses_whole(false, None, usize::MAX, None));
        assert_eq!(WHOLE_LIMIT.is_some(), cfg!(target_os = "android"));
    }

    #[test]
    fn only_the_apps_window_is_answered() {
        let app = vec!["tauri://localhost".to_owned()];
        let page: tauri::Url = "tauri://localhost/index.html".parse().unwrap();
        assert_eq!(
            allowed(MAIN_WEBVIEW, Some(&page), &app).unwrap(),
            "tauri://localhost"
        );

        // The single sign-on window, with a provider's page in it.
        let refused = allowed(
            "sso",
            Some(&"https://sso.example.org/".parse().unwrap()),
            &app,
        )
        .unwrap_err();
        assert_eq!(refused.0, 403);
        let refused = allowed("page", None, &app).unwrap_err();
        assert_eq!(refused.0, 403);
        assert_eq!(allowed(MAIN_WEBVIEW, None, &app).unwrap_err().0, 503);
    }

    #[test]
    fn the_main_window_led_elsewhere_is_refused() {
        let app = vec!["tauri://localhost".to_owned()];
        for elsewhere in [
            "https://homeserver.example.org/_matrix/static/",
            "http://localhost:43917/",
            "http://tauri.localhost/",
        ] {
            let page: tauri::Url = elsewhere.parse().unwrap();
            let refused = allowed(MAIN_WEBVIEW, Some(&page), &app).unwrap_err();
            assert_eq!(refused.0, 403, "{elsewhere}");
        }
    }

    #[test]
    fn the_apps_origin_is_where_tauri_serves_it() {
        use tauri::utils::config::WebviewUrl;
        let release = Build {
            dev: false,
            proxied_dev_server: false,
            https: false,
        };
        let index = WebviewUrl::App("index.html".into());
        let dev: tauri::Url = "http://localhost:8080".parse().unwrap();
        let own = if cfg!(windows) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        };
        assert_eq!(app_origins(&index, Some(&dev), None, release), [own]);
        let dev_build = Build {
            dev: true,
            ..release
        };
        assert_eq!(
            app_origins(&index, Some(&dev), None, dev_build),
            ["http://localhost:8080"]
        );
        // A build served from a URL of its own.
        let served: tauri::Url = "https://app.example.org/".parse().unwrap();
        assert_eq!(
            app_origins(&index, Some(&dev), Some(&served), release),
            ["https://app.example.org"]
        );
        // A phone's development build, pointed at a dev server.
        let phone = Build {
            dev: true,
            proxied_dev_server: true,
            https: false,
        };
        let window = WebviewUrl::External("http://localhost:9080/".parse().unwrap());
        assert_eq!(
            app_origins(&window, None, None, phone),
            [own, "http://localhost:9080"]
        );
        let window = WebviewUrl::External("https://elsewhere.example.org/".parse().unwrap());
        assert_eq!(
            app_origins(&window, None, None, phone),
            ["https://elsewhere.example.org"]
        );
    }

    #[test]
    fn the_answer_names_the_apps_origin() {
        let answer = for_origin(failure(404, "gone"), "tauri://localhost");
        assert_eq!(
            answer.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
            "tauri://localhost"
        );
        assert_eq!(answer.headers()[header::VARY], "Origin");
    }

    #[test]
    fn reads_downloads_and_thumbnails() {
        let media = parse("/%40ann%3Aexample.org/download/example.org/abcDEF", None).unwrap();
        assert_eq!(media.account, "@ann:example.org");
        assert!(matches!(
            &media.request.source,
            MediaSource::Plain(mxc) if mxc.as_str() == "mxc://example.org/abcDEF"
        ));
        assert!(matches!(media.request.format, MediaFormat::File));

        let media = parse(
            "/%40ann%3Aexample.org/thumbnail/example.org/abc",
            Some("width=95.6&height=40&method=crop&animated=true"),
        )
        .unwrap();
        let MediaFormat::Thumbnail(settings) = media.request.format else {
            panic!("not a thumbnail");
        };
        assert_eq!(settings.method, Method::Crop);
        assert_eq!(u64::from(settings.width), 96);
        assert_eq!(u64::from(settings.height), 40);
        assert!(settings.animated);
    }

    #[test]
    fn tells_queued_files() {
        let queued = parse(
            "/%40ann%3Aexample.org/download/send-queue.localhost/abc",
            None,
        )
        .unwrap();
        assert!(queued_media(&queued.request.source));
        let remote = parse("/%40ann%3Aexample.org/download/example.org/abc", None).unwrap();
        assert!(!queued_media(&remote.request.source));
        let lookalike = parse(
            "/%40ann%3Aexample.org/download/send-queue.localhost.example.org/abc",
            None,
        )
        .unwrap();
        assert!(!queued_media(&lookalike.request.source));
    }

    #[test]
    fn refuses_what_is_not_media() {
        assert!(parse("/%40ann%3Aexample.org/download/example.org", None).is_err());
        assert!(parse("/%40ann%3Aexample.org/delete/example.org/abc", None).is_err());
        assert!(parse("/%40ann%3Aexample.org/thumbnail/example.org/abc", None).is_err());
        assert!(parse("//download/example.org/abc", None).is_err());
    }

    #[test]
    fn reads_encrypted_files_for_their_own_address() {
        let file = serde_json::json!({
            "url": "mxc://example.org/secret",
            "key": {
                "kty": "oct",
                "key_ops": ["encrypt", "decrypt"],
                "alg": "A256CTR",
                "k": "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
                "ext": true
            },
            "iv": "AAAAAAAAAAAAAAAAAAAAAA",
            "hashes": { "sha256": "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU" },
            "v": "v2"
        });
        let encoded = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&file).unwrap());
        let media = parse(
            "/%40ann%3Aexample.org/encrypted/example.org/secret",
            Some(&format!("file={encoded}")),
        )
        .unwrap();
        assert!(matches!(media.request.source, MediaSource::Encrypted(_)));

        let elsewhere = parse(
            "/%40ann%3Aexample.org/encrypted/example.org/other",
            Some(&format!("file={encoded}")),
        );
        assert!(elsewhere.is_err());
    }

    #[test]
    fn answers_ranges() {
        let body: Vec<u8> = (0..100).collect();
        let whole = body_response(&body, None, false);
        assert_eq!(whole.status(), 200);
        assert_eq!(whole.body().len(), 100);

        let part = body_response(&body, Some("bytes=10-19"), false);
        assert_eq!(part.status(), 206);
        assert_eq!(part.body(), &body[10..20]);
        assert_eq!(part.headers()[header::CONTENT_RANGE], "bytes 10-19/100");

        let open = body_response(&body, Some("bytes=90-"), false);
        assert_eq!(open.body(), &body[90..]);
        let suffix = body_response(&body, Some("bytes=-5"), false);
        assert_eq!(suffix.body(), &body[95..]);
        let past = body_response(&body, Some("bytes=200-"), false);
        assert_eq!(past.status(), 416);
        let clamped = body_response(&body, Some("bytes=95-500"), false);
        assert_eq!(clamped.body(), &body[95..]);
    }

    #[test]
    fn a_long_range_comes_back_a_part_at_a_time() {
        let len = MAX_RANGE * 3 + 10;
        let body: Vec<u8> = (0..len).map(|i| (i % 251) as u8).collect();
        let first = body_response(&body, Some("bytes=0-"), false);
        assert_eq!(first.status(), 206);
        assert_eq!(first.body().len(), MAX_RANGE);
        assert_eq!(
            first.headers()[header::CONTENT_RANGE],
            format!("bytes 0-{}/{len}", MAX_RANGE - 1)
        );
        // A player asks on from where the answer stopped.
        let mut next = MAX_RANGE;
        let mut got = first.body().clone();
        while next < len {
            let part = body_response(&body, Some(&format!("bytes={next}-")), false);
            assert_eq!(part.status(), 206);
            assert!(part.body().len() <= MAX_RANGE);
            next += part.body().len();
            got.extend_from_slice(part.body());
        }
        assert_eq!(got, body);
        // The last bytes come whole, as they always have, except where the
        // webview skips (Android): there they too come a part at a time,
        // from where they start, and the caller asks on with `bytes=N-`.
        let suffix = format!("bytes=-{}", MAX_RANGE + 5);
        let from = len - MAX_RANGE - 5;
        let whole = answer_body(&body, Some(&suffix), false, false);
        assert_eq!(whole.body(), &body[from..]);
        assert_eq!(
            whole.headers()[header::CONTENT_RANGE],
            format!("bytes {from}-{}/{len}", len - 1)
        );
        let capped = answer_body(&body, Some(&suffix), false, true);
        assert_eq!(capped.body(), &body[from..from + MAX_RANGE]);
        assert_eq!(
            capped.headers()[header::CONTENT_RANGE],
            format!("bytes {from}-{}/{len}", from + MAX_RANGE - 1)
        );
        let bounded = body_response(&body, Some("bytes=5-14"), false);
        assert_eq!(bounded.body(), &body[5..15]);
    }

    /// Our side of the contract with Android's webview. That the webview
    /// and wry then hand the page exactly these bytes is checked only by the
    /// emulator suite (`web/tests/android.app.mjs`), which sees the real
    /// webview: its middle range fails if wry no longer keeps the webview's
    /// skip off the body.
    #[test]
    fn on_android_only_exact_range_forms_are_answered() {
        let len = MAX_RANGE * 2 + 10;
        let body: Vec<u8> = (0..len).map(|i| (i % 251) as u8).collect();
        for (range, from, to) in [
            ("bytes=100-199", 100, 199),
            ("  bytes=100-199 ", 100, 199),
            ("bytes=0-", 0, MAX_RANGE - 1),
            (
                "bytes=5000000-",
                5_000_000,
                (5_000_000 + MAX_RANGE - 1).min(len - 1),
            ),
            ("bytes=-20", len - 20, len - 1),
            ("bytes=-0000020", len - 20, len - 1),
        ] {
            for webview_skips in [true, false] {
                let answer = answer_body(&body, Some(range), false, webview_skips);
                assert_eq!(answer.status(), 206, "{range}");
                assert_eq!(
                    answer.headers()[header::CONTENT_RANGE],
                    format!("bytes {from}-{to}/{len}").as_str(),
                    "{range}"
                );
                // The body starts at the range's first byte.
                assert_eq!(answer.body(), &body[from..=to], "{range}");
            }
        }
        // What the webview reads as a range, but wry does not recognize:
        // refused with nothing, so no skip lands in a body that has no
        // prefix. Elsewhere they are read as before, or ignored.
        for range in [
            "bytes= 100-199",
            "bytes=100 - 199",
            "Bytes=100-199",
            "BYTES=100-199",
            "bytes =100-199",
            "bytes=100-199,300-399",
            "bytes=+100-199",
            "bytes=99999999999999999999999-",
            "bytes=abc",
            "",
        ] {
            let answer = answer_body(&body, Some(range), false, true);
            assert_eq!(answer.status(), 416, "{range:?}");
            assert!(answer.body().is_empty(), "{range:?}");
            assert_eq!(
                answer.headers()[header::CONTENT_RANGE],
                format!("bytes */{len}").as_str()
            );
        }
        let elsewhere = answer_body(&body, Some("bytes= 100-199"), false, false);
        assert_eq!(elsewhere.body(), &body[100..200]);
        let elsewhere = answer_body(&body, Some("Bytes=100-199"), false, false);
        assert_eq!(elsewhere.status(), 200);
        // Out of bounds is refused with nothing everywhere.
        for webview_skips in [true, false] {
            let past = answer_body(&body, Some(&format!("bytes={len}-")), false, webview_skips);
            assert_eq!(past.status(), 416);
            assert!(past.body().is_empty());
        }
    }

    /// Numbers past 32 bits are clamped to the body, not refused, on every
    /// width of `usize` (Android armv7 is 32-bit; the webview reads 64-bit).
    #[test]
    fn range_numbers_past_32_bits_are_clamped() {
        let body: Vec<u8> = (0..100).collect();
        let past = u64::from(u32::MAX) + 1;
        for webview_skips in [true, false] {
            let end = answer_body(
                &body,
                Some(&format!("bytes=0-{past}")),
                false,
                webview_skips,
            );
            assert_eq!(end.status(), 206);
            assert_eq!(end.headers()[header::CONTENT_RANGE], "bytes 0-99/100");
            assert_eq!(end.body(), &body);
            let suffix = answer_body(&body, Some(&format!("bytes=-{past}")), false, webview_skips);
            assert_eq!(suffix.status(), 206);
            assert_eq!(suffix.body(), &body);
            let start = answer_body(&body, Some(&format!("bytes={past}-")), false, webview_skips);
            assert_eq!(start.status(), 416);
            assert!(start.body().is_empty());
        }
    }

    #[test]
    fn a_head_keeps_a_range_body_where_the_webview_skips() {
        let body: Vec<u8> = (0..100).collect();
        let ranged = |skips| {
            head_or_get(
                true,
                answer_body(&body, Some("bytes=10-19"), false, skips),
                skips,
            )
        };
        assert_eq!(ranged(true).status(), 206);
        assert_eq!(ranged(true).body(), &body[10..20]);
        assert!(ranged(false).body().is_empty());
        let whole = head_or_get(true, answer_body(&body, None, false, true), true);
        assert_eq!(whole.status(), 200);
        assert!(whole.body().is_empty());
        let get = head_or_get(false, answer_body(&body, None, false, true), true);
        assert_eq!(get.body().len(), 100);
    }

    #[test]
    fn says_only_what_media_is() {
        let png = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
        assert_eq!(content_type(&png), "image/png");
        assert_eq!(
            content_type(b"<html><script>alert(1)</script></html>"),
            "application/octet-stream"
        );
    }

    #[test]
    fn keeps_the_latest_bodies() {
        let cache = Cache::default();
        for i in 0..6 {
            cache.put(format!("/{i}"), std::sync::Arc::new(vec![i as u8]));
        }
        assert!(cache.get("/0").is_none());
        assert_eq!(cache.get("/5").unwrap().as_slice(), &[5]);
        assert_eq!(cache.get("/2").unwrap().as_slice(), &[2]);

        // A large body is kept apart, the latest one only, so that the
        // pictures around a video that plays do not push it out.
        cache.put(
            "/video".to_owned(),
            std::sync::Arc::new(vec![0; LARGE_BODY + 1]),
        );
        for i in 0..CACHED_BODIES + 2 {
            cache.put(format!("/picture-{i}"), std::sync::Arc::new(vec![1; 10]));
        }
        assert!(cache.get("/video").is_some());
        assert!(cache.get("/2").is_none());
        cache.put(
            "/film".to_owned(),
            std::sync::Arc::new(vec![0; LARGE_BODY + 2]),
        );
        assert!(cache.get("/video").is_none());
        assert!(cache.get("/film").is_some());
        // The others fit in their own limit together.
        cache.put("/scan".to_owned(), std::sync::Arc::new(vec![0; LARGE_BODY]));
        assert!(cache.get("/scan").is_some());
        assert!(cache.get("/film").is_some());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn requests_that_come_together_share_one_fetch() {
        let cache = Arc::new(Cache::default());
        let fetches = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (release, released) = tokio::sync::watch::channel(false);
        let request = |key: &'static str| {
            let cache = cache.clone();
            let fetches = fetches.clone();
            let mut released = released.clone();
            tokio::spawn(async move {
                cache
                    .get_or_fetch(key, || async move {
                        fetches.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        released.wait_for(|r| *r).await.unwrap();
                        Ok(Arc::new(key.as_bytes().to_vec()))
                    })
                    .await
            })
        };
        let waiting: Vec<_> = (0..5).map(|_| request("/video")).collect();
        let other = request("/other");
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        release.send(true).unwrap();
        for answer in waiting {
            assert_eq!(answer.await.unwrap().unwrap().as_slice(), b"/video");
        }
        assert_eq!(other.await.unwrap().unwrap().as_slice(), b"/other");
        assert_eq!(fetches.load(std::sync::atomic::Ordering::SeqCst), 2);
        // Kept afterwards: no new fetch.
        assert!(
            cache
                .get_or_fetch("/video", || async {
                    Err((500, "fetched again".to_owned()))
                })
                .await
                .is_ok()
        );
        assert!(cache.pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_failure_is_not_kept() {
        let cache = Cache::default();
        let failed = cache
            .get_or_fetch("/flaky", || async { Err((502, "down".to_owned())) })
            .await;
        assert_eq!(failed.unwrap_err().0, 502);
        let later = cache
            .get_or_fetch("/flaky", || async { Ok(Arc::new(b"up".to_vec())) })
            .await;
        assert_eq!(later.unwrap().as_slice(), b"up");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_answer_that_takes_too_long_says_when_to_ask_again() {
        let cache = Arc::new(Cache::default());
        let slow = {
            let cache = cache.clone();
            async move {
                let body = cache
                    .get_or_fetch("/large", || async {
                        tokio::time::sleep(Duration::from_millis(300)).await;
                        Ok(Arc::new(b"at last".to_vec()))
                    })
                    .await
                    .unwrap();
                body_response(&body, None, false)
            }
        };
        let early = in_time(slow, Some(Duration::from_millis(50))).await;
        assert_eq!(early.status(), 503);
        assert_eq!(early.headers()[header::RETRY_AFTER], "1");
        assert!(
            early.headers()[header::ACCESS_CONTROL_EXPOSE_HEADERS]
                .to_str()
                .unwrap()
                .contains("Retry-After")
        );
        // The fetch went on, and the next request finds its body.
        tokio::time::sleep(Duration::from_millis(500)).await;
        let kept = cache
            .get_or_fetch("/large", || async {
                Err((500, "fetched again".to_owned()))
            })
            .await;
        assert_eq!(kept.unwrap().as_slice(), b"at last");
        // Without a limit the answer is simply awaited.
        let waited = in_time(
            async {
                tokio::time::sleep(Duration::from_millis(100)).await;
                body_response(b"slow but fine", None, false)
            },
            None,
        )
        .await;
        assert_eq!(waited.status(), 200);
    }

    #[test]
    fn decrypted_bodies_stay_out_of_the_webview_cache() {
        let body = b"plain words".to_vec();
        let plain = body_response(&body, None, false);
        assert!(
            plain.headers()[header::CACHE_CONTROL]
                .to_str()
                .unwrap()
                .contains("immutable")
        );
        let decrypted = body_response(&body, None, true);
        assert_eq!(decrypted.headers()[header::CACHE_CONTROL], "no-store");
        let part = body_response(&body, Some("bytes=0-3"), true);
        assert_eq!(part.headers()[header::CACHE_CONTROL], "no-store");
    }

    #[test]
    fn refusals_are_not_found_and_outages_are_bad_gateways() {
        let refused = |status: u16| BackendError {
            code: ErrorCode::Matrix,
            message: String::new(),
            matrix: Some(dirac_core::protocol::MatrixErrorInfo {
                errcode: "M_UNKNOWN".to_owned(),
                status,
                retry_after_ms: None,
            }),
        };
        assert_eq!(failure_status(&refused(404)), 404);
        assert_eq!(
            failure_status(&refused(400)),
            404,
            "Continuwuity's missing media"
        );
        assert_eq!(failure_status(&refused(401)), 403);
        assert_eq!(failure_status(&refused(403)), 403);
        assert_eq!(failure_status(&refused(429)), 429);
        assert_eq!(failure_status(&refused(500)), 502);
        assert_eq!(
            failure_status(&BackendError::new(ErrorCode::NotFound, "no account")),
            404
        );
        assert_eq!(
            failure_status(&BackendError::new(ErrorCode::Network, "offline")),
            502
        );
    }
}
