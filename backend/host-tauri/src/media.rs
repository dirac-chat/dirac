//! The `dirac-media` scheme: Matrix media by URL, for `<img>`, `<video>`
//! and `fetch` in the window.
//!
//! ```text
//! <base>/<account>/download/<server>/<media ID>
//! <base>/<account>/thumbnail/<server>/<media ID>?width=96&height=96&method=crop&animated=true
//! <base>/<account>/encrypted/<server>/<media ID>?file=<the event's `file`, as base64url JSON>
//! ```
//!
//! `<base>` is `dirac-media://localhost` where the webview takes custom
//! schemes as they are, and `http://dirac-media.localhost` on Windows and
//! Android. `<account>` is the MXID, percent-encoded. Encrypted media comes
//! back decrypted. The answer honors a `Range` header, which video needs to
//! seek.

use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    sync::{Arc, Mutex},
    time::Duration,
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use dirac_core::{
    Backend,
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
/// What a request that came too early is told to wait before asking again.
const RETRY_AFTER_SECONDS: u64 = 1;
/// The most one answer to a range request carries. Players ask for the
/// rest of the file (`bytes=N-`) and take less, asking again for what they
/// still need; every answer is copied whole into the webview (on Android
/// into the Java heap), so it stays small whatever the file's size.
const MAX_RANGE: usize = 4 * 1024 * 1024;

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
    fn get(&self, key: &str) -> Option<Body> {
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
    match infer::get(body) {
        Some(kind)
            if matches!(
                kind.matcher_type(),
                infer::MatcherType::Image | infer::MatcherType::Video | infer::MatcherType::Audio
            ) =>
        {
            kind.mime_type()
        }
        _ => "application/octet-stream",
    }
}

/// The first byte range of a `Range` header, clamped to the body and, when
/// it names its first byte, to [`MAX_RANGE`]. A range of the last `n` bytes
/// is answered whole.
fn byte_range(header: &str, len: usize) -> Option<Result<(usize, usize), ()>> {
    let spec = header.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start, end) = first.split_once('-')?;
    if len == 0 {
        return Some(Err(()));
    }
    let (range, capped) = match (start.trim(), end.trim()) {
        ("", "") => return Some(Err(())),
        // The last `n` bytes.
        ("", suffix) => {
            let n: usize = suffix.parse().ok()?;
            if n == 0 {
                return Some(Err(()));
            }
            ((len.saturating_sub(n), len - 1), false)
        }
        (start, end) => {
            let start: usize = start.parse().ok()?;
            let end: usize = if end.is_empty() {
                len - 1
            } else {
                end.parse::<usize>().ok()?.min(len - 1)
            };
            if start > end || start >= len {
                return Some(Err(()));
            }
            ((start, end), true)
        }
    };
    let (start, end) = range;
    if capped {
        Some(Ok((start, end.min(start + MAX_RANGE - 1))))
    } else {
        Some(Ok((start, end)))
    }
}

fn base(status: u16) -> tauri::http::response::Builder {
    Response::builder()
        .status(status)
        // The window's own origin differs from the scheme's.
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            "Content-Length, Content-Range, Retry-After",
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
/// Android's webview skips to a range's first byte in the body it is given;
/// wry (0.57 and later) puts that many bytes in front of a `206` body
/// without ever reading them out, so the skip lands on the body's start.
pub(crate) fn body_response(
    body: &[u8],
    range: Option<&str>,
    decrypted: bool,
) -> Response<Vec<u8>> {
    let len = body.len();
    let ok = |status: u16| {
        base(status)
            .header(header::CONTENT_TYPE, content_type(body))
            .header(header::ACCEPT_RANGES, "bytes")
            .header(
                header::CACHE_CONTROL,
                if decrypted {
                    "no-store"
                } else {
                    // What an address holds never changes.
                    "private, max-age=31536000, immutable"
                },
            )
    };
    match range.and_then(|r| byte_range(r, len)) {
        None => ok(200).body(body.to_vec()).unwrap(),
        Some(Ok((start, end))) => ok(206)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
            .body(body[start..=end].to_vec())
            .unwrap(),
        Some(Err(())) => base(416)
            .header(header::CONTENT_RANGE, format!("bytes */{len}"))
            .body(Vec::new())
            .unwrap(),
    }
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

pub(crate) async fn respond(
    backend: &Backend,
    cache: &Cache,
    request: &Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let method = request.method();
    if method == tauri::http::Method::OPTIONS {
        return base(204)
            .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD")
            .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range")
            .body(Vec::new())
            .unwrap();
    }
    if method != tauri::http::Method::GET && method != tauri::http::Method::HEAD {
        return failure(405, "only GET");
    }
    let uri = request.uri();
    let key = uri.path_and_query().map(|p| p.as_str()).unwrap_or("");
    let range = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok());

    let media = match parse(uri.path(), uri.query()) {
        Ok(media) => media,
        Err(error) => return failure(400, &error),
    };
    let decrypted = matches!(media.request.source, MediaSource::Encrypted(_));
    let fetched = cache
        .get_or_fetch(key, || async {
            backend
                .media_content(&media.account, &media.request)
                .await
                .map(Arc::new)
                .map_err(|error| (failure_status(&error), error.message))
        })
        .await;
    let body = match fetched {
        Ok(body) => body,
        Err((status, message)) => return failure(status, &message),
    };
    let mut response = body_response(&body, range, decrypted);
    if method == tauri::http::Method::HEAD {
        response.body_mut().clear();
    }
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

#[cfg(test)]
mod tests {
    use super::*;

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
        // The last bytes come whole, however many.
        let suffix = body_response(&body, Some(&format!("bytes=-{}", MAX_RANGE + 5)), false);
        assert_eq!(suffix.body(), &body[len - MAX_RANGE - 5..]);
        let bounded = body_response(&body, Some("bytes=5-14"), false);
        assert_eq!(bounded.body(), &body[5..15]);
    }

    #[test]
    fn what_androids_webview_makes_of_a_range_answer_is_the_range() {
        let len = MAX_RANGE * 2 + 10;
        let body: Vec<u8> = (0..len).map(|i| (i % 251) as u8).collect();
        // What reaches the page on Android. For `bytes=N-` and `bytes=N-M`,
        // wry puts the Content-Range start's worth of bytes in front of a
        // 206 body, and the webview skips to N, using up those bytes. For
        // `bytes=-n` wry adds nothing and the webview skips to n bytes
        // before the end of the body it is given.
        let delivered = |range: &str| {
            let answer = body_response(&body, Some(range), false);
            assert_eq!(answer.status(), 206);
            let spec = &range["bytes=".len()..];
            let skip = if let Some(n) = spec.strip_prefix('-') {
                answer.body().len() - n.parse::<usize>().unwrap()
            } else {
                let content_range = answer.headers()[header::CONTENT_RANGE].to_str().unwrap();
                let prefix: usize = content_range["bytes ".len()..]
                    .split('-')
                    .next()
                    .unwrap()
                    .parse()
                    .unwrap();
                let first: usize = spec.split('-').next().unwrap().parse().unwrap();
                assert_eq!(prefix, first);
                first - prefix
            };
            answer.body()[skip..].to_vec()
        };
        assert_eq!(delivered("bytes=100-199"), &body[100..200]);
        let start = MAX_RANGE + 7;
        assert_eq!(
            delivered(&format!("bytes={start}-")),
            &body[start..start + MAX_RANGE]
        );
        assert_eq!(delivered("bytes=0-"), &body[..MAX_RANGE]);
        assert_eq!(delivered("bytes=-20"), &body[len - 20..]);
        // A seek deep into the file carries no more than one part.
        let deep = body_response(&body, Some(&format!("bytes={}-", len - 30)), false);
        assert_eq!(deep.body().len(), 30);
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
