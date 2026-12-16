//! Tweets for the browser tabs of the desktop app and of a Dirac server,
//! which connect to their own server only: there the backend asks FxTwitter
//! for what a link preview of a tweet or a profile shows, and fetches that
//! tweet's pictures and video, as the desktop window's page asks and fetches
//! them itself.
//!
//! It is no proxy for anything else. The page names a tweet or a profile,
//! and the address at FxTwitter is built here from that name alone
//! ([`api_url`]). A picture or a video is fetched only from the hosts
//! FxTwitter's answers name for them ([`MEDIA_HOSTS`]), over https, at a
//! public address, every redirect checked again, with no cookie, token or
//! `Referer`, and only as a picture or a video of the kinds a card shows
//! ([`media_kind`]), within a size and a time ([`Limits`]). Where the
//! backend has a proxy (`DIRAC_SERVER_PROXY` on a Dirac server), every one
//! of these requests goes through it.

use std::time::Duration;

use dirac_protocol::{BackendError, ErrorCode};
use matrix_sdk::{bytes::Bytes, reqwest};
use url::Url;

use crate::transport::{LinkedFailure, LinkedRefused};

/// FxTwitter's API, which answers for a tweet or a profile.
pub const API_HOST: &str = "api.fxtwitter.com";

/// The hosts FxTwitter's answers name for a tweet's media: pictures,
/// avatars and video posters (`pbs.twimg.com`), videos and GIFs
/// (`video.twimg.com`) and the picture of several photos together
/// (`mosaic.fxtwitter.com`).
pub const MEDIA_HOSTS: [&str; 3] = ["pbs.twimg.com", "video.twimg.com", "mosaic.fxtwitter.com"];

/// How much and how long a fetch may take.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Limits {
    /// The most bytes of an answer.
    pub bytes: u64,
    /// How long the answer may take to start.
    pub answer: Duration,
    /// The longest pause in its body.
    pub idle: Duration,
    /// How long the whole of it may take.
    pub whole: Duration,
}

/// A tweet's or a profile's answer: small, and soon there.
pub(crate) const ANSWER: Limits = Limits {
    bytes: 2 * 1024 * 1024,
    answer: Duration::from_secs(20),
    idle: Duration::from_secs(20),
    whole: Duration::from_secs(30),
};

/// A picture.
pub(crate) const PICTURE: Limits = Limits {
    bytes: 25 * 1024 * 1024,
    answer: Duration::from_secs(30),
    idle: Duration::from_secs(30),
    whole: Duration::from_secs(5 * 60),
};

/// A video, which the browser reads a part at a time as it plays, and may
/// stop reading for a while once it has enough.
pub(crate) const VIDEO: Limits = Limits {
    bytes: 1024 * 1024 * 1024,
    answer: Duration::from_secs(30),
    idle: Duration::from_secs(60),
    whole: Duration::from_secs(30 * 60),
};

/// A name of a profile or of a tweet's author, as the page may give it.
fn name_ok(name: &str) -> bool {
    (1..=50).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// A language a translation is asked in (`en`, `pt-br`, `zh-hant`).
fn language_ok(code: &str) -> bool {
    let mut parts = code.split('-');
    let first = parts.next().unwrap_or_default();
    let rest: Vec<&str> = parts.collect();
    (2..=3).contains(&first.len())
        && first.bytes().all(|b| b.is_ascii_alphabetic())
        && rest.len() <= 1
        && rest.iter().all(|part| {
            (2..=8).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_alphanumeric())
        })
}

/// FxTwitter's address for `path`, the page's name of a profile
/// (`/<name>`) or of a tweet (`/status/<ID>`, `/i/web/status/<ID>`,
/// `/<name>/status/<ID>`, each with a language after it for a translation),
/// or `None` for anything else.
pub fn api_url(path: &str) -> Option<Url> {
    let segments: Vec<&str> = path.strip_prefix('/')?.split('/').collect();
    let id_ok = |id: &str| (1..=25).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit());
    let ok = match segments.as_slice() {
        [name] => name_ok(name),
        ["status", id] => id_ok(id),
        ["status", id, lang] => id_ok(id) && language_ok(lang),
        ["i", "web", "status", id] => id_ok(id),
        ["i", "web", "status", id, lang] => id_ok(id) && language_ok(lang),
        [name, "status", id] => name_ok(name) && id_ok(id),
        [name, "status", id, lang] => name_ok(name) && id_ok(id) && language_ok(lang),
        _ => false,
    };
    ok.then(|| Url::parse(&format!("https://{API_HOST}{path}")).ok())
        .flatten()
}

/// Whether `url` is on `hosts`, over https, with nothing but a host, a
/// path and a query: no user, password or other port.
fn on_hosts(url: &Url, hosts: &[&str]) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && matches!(url.host(), Some(url::Host::Domain(host)) if hosts.contains(&host))
}

/// A tweet's picture or video at `url`, if it is on [`MEDIA_HOSTS`].
pub fn media_url(url: &str) -> Option<Url> {
    let url = Url::parse(url).ok()?;
    on_hosts(&url, &MEDIA_HOSTS).then_some(url)
}

/// The kinds of file a card shows, by the answer's `Content-Type`: the
/// [`Limits`] it is held to, and the type it is handed on as. Nothing a
/// browser would run (no SVG, no HTML).
pub(crate) fn media_kind(content_type: &str) -> Option<(Limits, &'static str)> {
    let essence = content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    Some(match essence.as_str() {
        "image/jpeg" | "image/jpg" => (PICTURE, "image/jpeg"),
        "image/png" => (PICTURE, "image/png"),
        "image/webp" => (PICTURE, "image/webp"),
        "image/gif" => (PICTURE, "image/gif"),
        "image/avif" => (PICTURE, "image/avif"),
        "video/mp4" => (VIDEO, "video/mp4"),
        "video/webm" => (VIDEO, "video/webm"),
        _ => return None,
    })
}

/// The one range of bytes a `Range` header asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Asked {
    /// From a byte on, to another (inclusive) or to the end.
    From(u64, Option<u64>),
    /// The last bytes, this many.
    Last(u64),
}

/// The range a `Range` header the browser may pass on asks for: one range
/// of bytes, in order, and not empty.
pub fn parse_range(range: &str) -> Option<Asked> {
    let (start, end) = range.strip_prefix("bytes=")?.split_once('-')?;
    let number = |s: &str| {
        (!s.is_empty() && s.len() <= 19 && s.bytes().all(|b| b.is_ascii_digit()))
            .then(|| s.parse::<u64>().ok())
            .flatten()
    };
    match (start.is_empty(), end.is_empty()) {
        (true, false) => number(end).filter(|&n| n > 0).map(Asked::Last),
        (false, true) => number(start).map(|start| Asked::From(start, None)),
        (false, false) => {
            let (start, end) = (number(start)?, number(end)?);
            (start <= end).then_some(Asked::From(start, Some(end)))
        }
        (true, true) => None,
    }
}

/// Whether `range` is one [`parse_range`] takes.
pub fn range_ok(range: &str) -> bool {
    parse_range(range).is_some()
}

/// Whether a `Content-Range` of a 206 answers `asked`, and `length` (the
/// part's `Content-Length`, where given) fits it.
fn part_matches(content_range: &str, asked: Asked, length: Option<u64>) -> bool {
    let Some((span, total)) = content_range
        .strip_prefix("bytes ")
        .and_then(|rest| rest.split_once('/'))
    else {
        return false;
    };
    let Some((first, last)) = span.split_once('-') else {
        return false;
    };
    let (Ok(first), Ok(last)) = (first.parse::<u64>(), last.parse::<u64>()) else {
        return false;
    };
    let total = match total {
        "*" => None,
        total => match total.parse::<u64>() {
            Ok(total) => Some(total),
            Err(_) => return false,
        },
    };
    let fits = first <= last
        && total.is_none_or(|total| last < total)
        && length.is_none_or(|length| length == last - first + 1);
    fits && match asked {
        Asked::From(start, end) => first == start && end.is_none_or(|end| last <= end),
        Asked::Last(n) => last - first < n && total.is_none_or(|total| last + 1 == total),
    }
}

/// An answer on its way: its status (200, or 206 for a part), what it is,
/// and its body a part at a time.
pub struct TweetFetch {
    pub status: u16,
    pub content_type: &'static str,
    pub length: Option<u64>,
    pub content_range: Option<String>,
    response: reqwest::Response,
    received: u64,
    limits: Limits,
    deadline: tokio::time::Instant,
    /// Its place among the requests that may be on their way at once.
    _permit: tokio::sync::SemaphorePermit<'static>,
}

/// How many answers, and how many pictures or videos, may be asked for at
/// once, whatever the number of tabs: more wait their turn, within their
/// time to answer.
pub(crate) static ANSWERS_AT_ONCE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);
pub(crate) static MEDIA_AT_ONCE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(24);

impl TweetFetch {
    /// The next part of the body, or `None` once it is all there. Fails past
    /// the size or the time it is held to, or once it is shorter or longer
    /// than it said.
    pub async fn next_part(&mut self) -> Result<Option<Bytes>, BackendError> {
        let chunk = tokio::time::timeout_at(
            self.deadline,
            tokio::time::timeout(self.limits.idle, self.response.chunk()),
        )
        .await;
        let chunk = match chunk {
            Err(_) | Ok(Err(_)) => {
                return Err(BackendError::new(
                    ErrorCode::Network,
                    "FxTwitter took too long",
                ));
            }
            Ok(Ok(Err(error))) => return Err(crate::error::from_reqwest(&error)),
            Ok(Ok(Ok(chunk))) => chunk,
        };
        let Some(chunk) = chunk else {
            if self.length.is_some_and(|length| length != self.received) {
                return Err(BackendError::new(
                    ErrorCode::Network,
                    "the answer was cut short",
                ));
            }
            return Ok(None);
        };
        self.received += chunk.len() as u64;
        if self.received > self.limits.bytes
            || self.length.is_some_and(|length| self.received > length)
        {
            return Err(too_large());
        }
        Ok(Some(chunk))
    }

    /// The body as the server hands it to the browser, a part at a time,
    /// holding `place` (a place of the browser's own) until it ends. The
    /// parts are read on a task of their own, one ahead of the browser: the
    /// browser has the idle time to take each one and the whole time for all
    /// of them, whether it reads or not, so a browser that stops reading (a
    /// paused video with its buffer full) gives back its place and the
    /// connection upstream. It asks again, by a range, once it plays on. A
    /// body that is given up ends in an error, never as if it were whole.
    pub fn into_parts(
        self,
        place: Option<tokio::sync::OwnedSemaphorePermit>,
    ) -> impl futures_util::Stream<Item = std::io::Result<Bytes>> + Send + 'static {
        enum Part {
            Data(Bytes),
            Done,
            Failed(String),
        }
        let (send, receive) = tokio::sync::mpsc::channel::<Part>(1);
        let idle = self.limits.idle;
        let deadline = self.deadline;
        let mut fetch = self;
        tokio::spawn(async move {
            let _place = place;
            loop {
                let (part, last) = match fetch.next_part().await {
                    Ok(Some(data)) => (Part::Data(data), false),
                    Ok(None) => (Part::Done, true),
                    Err(error) => (Part::Failed(error.message), true),
                };
                let by = deadline.min(tokio::time::Instant::now() + idle);
                let taken = tokio::time::timeout_at(by, send.send(part)).await;
                if last || !matches!(taken, Ok(Ok(()))) {
                    // Done, failed, or given up: `fetch` goes, with its place
                    // and its connection.
                    return;
                }
            }
        });
        futures_util::stream::unfold(Some(receive), |receive| async move {
            let mut receive = receive?;
            match receive.recv().await {
                Some(Part::Data(data)) => Some((Ok(data), Some(receive))),
                Some(Part::Done) => None,
                Some(Part::Failed(message)) => Some((Err(std::io::Error::other(message)), None)),
                None => Some((
                    Err(std::io::Error::other("the browser stopped taking the file")),
                    None,
                )),
            }
        })
    }

    /// The whole body.
    pub async fn whole(mut self) -> Result<Vec<u8>, BackendError> {
        let mut body = Vec::new();
        while let Some(part) = self.next_part().await? {
            body.extend_from_slice(&part);
        }
        Ok(body)
    }
}

fn too_large() -> BackendError {
    BackendError::new(
        ErrorCode::BadRequest,
        "the answer is larger than Dirac takes",
    )
}

fn refused() -> BackendError {
    BackendError::new(
        ErrorCode::Insecure,
        "Dirac fetches only a tweet's own pictures and video",
    )
}

/// What a fetch asks for.
pub(crate) struct Ask<'a> {
    pub url: Url,
    pub range: Option<&'a str>,
    /// Whether the answer is FxTwitter's JSON (else a picture or a video).
    pub json: bool,
}

/// Fetches `ask` over `client` (a [`crate::transport::linked_client`]),
/// checking the address and every redirect with `allowed`, and the names
/// here first where `check_names` (a proxy resolves them).
pub(crate) async fn fetch(
    client: &reqwest::Client,
    ask: Ask<'_>,
    allowed: impl Fn(&Url) -> Result<(), LinkedRefused>,
    check_names: bool,
) -> Result<TweetFetch, BackendError> {
    let first = if ask.json { ANSWER } else { PICTURE };
    let started = tokio::time::Instant::now();
    let asked = match ask.range {
        Some(range) => Some(
            parse_range(range).ok_or_else(|| BackendError::bad_request("not a range of bytes"))?,
        ),
        None => None,
    };
    let gate = if ask.json {
        &ANSWERS_AT_ONCE
    } else {
        &MEDIA_AT_ONCE
    };
    let permit = match tokio::time::timeout(first.answer, gate.acquire()).await {
        Ok(Ok(permit)) => permit,
        _ => {
            return Err(BackendError::new(
                ErrorCode::Network,
                "too many requests to FxTwitter at once",
            ));
        }
    };
    let get = crate::transport::linked_get_with(client, ask.url, allowed, check_names, ask.range);
    let response = match tokio::time::timeout(first.answer, get).await {
        Err(_) => {
            return Err(BackendError::new(
                ErrorCode::Network,
                "FxTwitter did not answer in time",
            ));
        }
        Ok(Err(LinkedFailure::Refused)) => return Err(refused()),
        Ok(Err(LinkedFailure::TooManyRedirects)) => {
            return Err(BackendError::new(ErrorCode::Network, "too many redirects"));
        }
        Ok(Err(LinkedFailure::Http(error))) => return Err(crate::error::from_reqwest(&error)),
        Ok(Ok(response)) => response,
    };
    let status = response.status().as_u16();
    let partial = status == 206 && asked.is_some();
    if status == 416 && asked.is_some() {
        // Past the end: the browser learns the length, where it is told.
        let content_range = response
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .filter(|v| {
                v.strip_prefix("bytes */").is_some_and(|n| {
                    !n.is_empty() && n.len() <= 19 && n.bytes().all(|b| b.is_ascii_digit())
                })
            })
            .map(str::to_owned);
        return Ok(TweetFetch {
            status,
            content_type: "text/plain; charset=utf-8",
            length: Some(0),
            content_range,
            response,
            received: 0,
            limits: PICTURE,
            deadline: started + PICTURE.whole,
            _permit: permit,
        });
    }
    if status != 200 && !partial {
        return Err(BackendError::new(
            ErrorCode::Network,
            format!("FxTwitter's answer was {status}"),
        ));
    }
    let given = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let (limits, content_type) = if ask.json {
        let essence = given.split(';').next().unwrap_or_default().trim();
        if !essence.eq_ignore_ascii_case("application/json") {
            return Err(BackendError::new(
                ErrorCode::Network,
                "FxTwitter's answer is not JSON",
            ));
        }
        (ANSWER, "application/json")
    } else {
        media_kind(&given).ok_or_else(refused)?
    };
    let length = response.content_length();
    if length.is_some_and(|length| length > limits.bytes) {
        return Err(too_large());
    }
    let content_range = partial
        .then(|| response.headers().get(reqwest::header::CONTENT_RANGE))
        .flatten()
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    if let Some(asked) = asked.filter(|_| partial)
        && !content_range
            .as_deref()
            .is_some_and(|range| part_matches(range, asked, length))
    {
        return Err(BackendError::new(
            ErrorCode::Network,
            "a part came that is not the one asked for",
        ));
    }
    Ok(TweetFetch {
        status,
        content_type,
        length,
        content_range,
        response,
        received: 0,
        limits,
        deadline: started + limits.whole,
        _permit: permit,
    })
}

/// The client for these requests, made once for each proxy setting.
fn client_for(proxy: Option<String>) -> Result<reqwest::Client, BackendError> {
    static CLIENT: std::sync::Mutex<Option<(Option<String>, reqwest::Client)>> =
        std::sync::Mutex::new(None);
    let mut kept = CLIENT.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((for_proxy, client)) = kept.as_ref()
        && *for_proxy == proxy
    {
        return Ok(client.clone());
    }
    let client =
        crate::transport::linked_client(proxy.clone(), crate::transport::LinkedAsk::ByTheApp)?;
    *kept = Some((proxy, client.clone()));
    Ok(client)
}

/// Whether the first address of a fetch, and every one a redirect names,
/// may be fetched: on `hosts`, over https, with no user, password or other
/// port ([`on_hosts`]), and, as for any linked picture the app fetches, not
/// this device or a non-public address ([`crate::transport::linked_destination`]).
pub(crate) fn tweet_hop_allowed<'a>(
    hosts: &'a [&'a str],
) -> impl Fn(&Url) -> Result<(), LinkedRefused> + 'a {
    move |url: &Url| {
        if on_hosts(url, hosts) {
            crate::transport::linked_destination(url, crate::transport::LinkedAsk::ByTheApp)
        } else {
            Err(LinkedRefused)
        }
    }
}

impl crate::Backend {
    /// FxTwitter's answer for a tweet or a profile the page names by `path`
    /// (see [`api_url`]), as JSON.
    pub async fn tweet_answer(&self, path: &str) -> Result<Vec<u8>, BackendError> {
        let url =
            api_url(path).ok_or_else(|| BackendError::bad_request("not a tweet or a profile"))?;
        self.tweet_fetch(url, &[API_HOST], None, true)
            .await?
            .whole()
            .await
    }

    /// A tweet's picture or video at `url` (see [`media_url`]), or the part
    /// `range` of it, a part at a time.
    pub async fn tweet_media(
        &self,
        url: &str,
        range: Option<&str>,
    ) -> Result<TweetFetch, BackendError> {
        let url = media_url(url).ok_or_else(refused)?;
        if range.is_some_and(|range| !range_ok(range)) {
            return Err(BackendError::bad_request("not a range of bytes"));
        }
        self.tweet_fetch(url, &MEDIA_HOSTS, range, false).await
    }

    async fn tweet_fetch(
        &self,
        url: Url,
        hosts: &[&str],
        range: Option<&str>,
        json: bool,
    ) -> Result<TweetFetch, BackendError> {
        let proxy = self.inner.host.proxy();
        let proxied = proxy.is_some();
        let client = client_for(proxy)?;
        let ask = Ask { url, range, json };
        fetch(&client, ask, tweet_hop_allowed(hosts), proxied).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn only_a_tweet_or_a_profile_is_asked_for() {
        for (path, ok) in [
            ("/someone", true),
            ("/some_one_2", true),
            ("/someone/status/1234567890", true),
            ("/someone/status/1234567890/en", true),
            ("/someone/status/1234567890/pt-br", true),
            ("/status/42", true),
            ("/i/web/status/42", true),
            ("/i/web/status/42/ja", true),
            ("", false),
            ("/", false),
            ("someone", false),
            ("/someone/", false),
            ("/someone/likes", false),
            ("/someone/status/abc", false),
            ("/someone/status/12/en/more", false),
            ("/someone/status/12/e", false),
            ("/someone/status/12/english-language-x", false),
            ("/some.one", false),
            ("/../etc/passwd", false),
            ("/someone/status/12?x=1", false),
            ("/someone/status/12#x", false),
            ("/someone%2fstatus", false),
            ("/@someone", false),
            ("//evil.example/x", false),
            ("/someone/status/12/en%00", false),
        ] {
            assert_eq!(api_url(path).is_some(), ok, "{path}");
        }
        assert_eq!(
            api_url("/someone/status/12/en").unwrap().as_str(),
            "https://api.fxtwitter.com/someone/status/12/en"
        );
    }

    #[test]
    fn media_comes_only_from_the_hosts_fxtwitter_names() {
        for (url, ok) in [
            ("https://pbs.twimg.com/media/abc.jpg?name=orig", true),
            (
                "https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/a.mp4",
                true,
            ),
            ("https://mosaic.fxtwitter.com/jpeg/1/a/b", true),
            ("http://pbs.twimg.com/media/abc.jpg", false),
            ("https://pbs.twimg.com:8443/media/abc.jpg", false),
            ("https://user:pw@pbs.twimg.com/media/abc.jpg", false),
            ("https://pbs.twimg.com.evil.example/a.jpg", false),
            ("https://evil.example/pbs.twimg.com/a.jpg", false),
            ("https://api.fxtwitter.com/someone", false),
            ("https://twimg.com/a.jpg", false),
            ("https://127.0.0.1/a.jpg", false),
            ("https://localhost/a.jpg", false),
            ("ftp://pbs.twimg.com/a.jpg", false),
            ("/relative/a.jpg", false),
        ] {
            assert_eq!(media_url(url).is_some(), ok, "{url}");
        }
    }

    #[test]
    fn only_pictures_and_videos_a_card_shows_pass() {
        assert!(media_kind("image/jpeg").is_some());
        assert!(media_kind("Image/PNG; charset=x").is_some());
        assert!(media_kind("video/mp4").is_some());
        for refused in [
            "image/svg+xml",
            "text/html",
            "application/javascript",
            "",
            "video/mp2t",
        ] {
            assert!(media_kind(refused).is_none(), "{refused}");
        }
        assert!(range_ok("bytes=0-"));
        assert!(range_ok("bytes=100-199"));
        assert!(range_ok("bytes=-500"));
        assert_eq!(parse_range("bytes=5-5"), Some(Asked::From(5, Some(5))));
        for bad in ["bytes=9-2", "bytes=-0", "bytes=99999999999999999999-"] {
            assert!(!range_ok(bad), "{bad}");
        }
        for bad in [
            "bytes=-",
            "bytes=0-1,5-9",
            "items=0-1",
            "bytes=a-b",
            "0-1",
            "bytes=0-1\r\nX: y",
        ] {
            assert!(!range_ok(bad), "{bad}");
        }
    }

    /// A server on this device that answers each request with what
    /// `answer` gives for its first line, and passes the requests on.
    async fn stand_in(
        answer: impl Fn(&str) -> Vec<u8> + Send + Sync + 'static,
    ) -> (
        std::net::SocketAddr,
        tokio::sync::mpsc::UnboundedReceiver<String>,
    ) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (seen, requests) = tokio::sync::mpsc::unbounded_channel();
        let answer = std::sync::Arc::new(answer);
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let seen = seen.clone();
                let answer = answer.clone();
                tokio::spawn(async move {
                    let mut request = Vec::new();
                    let mut buf = [0u8; 4096];
                    while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                        let Ok(n) = socket.read(&mut buf).await else {
                            return;
                        };
                        if n == 0 {
                            return;
                        }
                        request.extend_from_slice(&buf[..n]);
                    }
                    let request = String::from_utf8_lossy(&request).into_owned();
                    let reply = answer(request.lines().next().unwrap_or_default());
                    let _ = seen.send(request);
                    let _ = socket.write_all(&reply).await;
                });
            }
        });
        (address, requests)
    }

    fn reply(status: &str, headers: &str, body: &[u8]) -> Vec<u8> {
        let mut reply = format!(
            "HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
        reply.extend_from_slice(body);
        reply
    }

    /// [`fetch`] from the stand-in on this device by plain http, which
    /// stands in for the hosts: every other host is refused.
    async fn fetch_from(
        client: &reqwest::Client,
        url: &str,
        range: Option<&str>,
        json: bool,
    ) -> Result<TweetFetch, BackendError> {
        let url = Url::parse(url).unwrap();
        let ask = Ask { url, range, json };
        let allowed = |u: &Url| -> Result<(), LinkedRefused> {
            if u.host_str() == Some("127.0.0.1") && u.username().is_empty() {
                Ok(())
            } else {
                Err(LinkedRefused)
            }
        };
        fetch(client, ask, allowed, false).await
    }

    #[test]
    fn every_hop_of_a_fetch_is_held_to_the_hosts() {
        let media = tweet_hop_allowed(&MEDIA_HOSTS);
        let api = tweet_hop_allowed(&[API_HOST]);
        let at = |url: &str| Url::parse(url).unwrap();
        assert!(media(&at("https://pbs.twimg.com/x")).is_ok());
        assert!(media(&at("https://video.twimg.com/x.mp4")).is_ok());
        assert!(api(&at("https://api.fxtwitter.com/someone")).is_ok());
        for refused in [
            "https://evil.example/x",
            "http://pbs.twimg.com/x",
            "https://pbs.twimg.com:8443/x",
            "https://u@pbs.twimg.com/x",
            "https://u:p@pbs.twimg.com/x",
            "https://pbs.twimg.com.evil.example/x",
            "https://127.0.0.1/x",
            "https://localhost/x",
            "https://api.fxtwitter.com/someone",
        ] {
            assert!(media(&at(refused)).is_err(), "{refused}");
        }
        assert!(api(&at("https://pbs.twimg.com/x")).is_err());
    }

    #[tokio::test]
    async fn a_browser_that_stops_reading_gives_its_place_back() {
        // A file far larger than what the sockets hold, sent as fast as it
        // is taken; the stand-in learns when the server lets go of it.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (gone, let_go) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = socket.read(&mut buf).await;
            let size = 512 * 1024 * 1024u64;
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: {size}\r\n\r\n"
            );
            let _ = socket.write_all(head.as_bytes()).await;
            let chunk = vec![b'v'; 64 * 1024];
            while socket.write_all(&chunk).await.is_ok() {}
            let _ = gone.send(());
        });
        let client = crate::transport::linked_client_where(None, false).unwrap();
        let mut fetched = fetch_from(&client, &format!("http://{address}/long.mp4"), None, false)
            .await
            .unwrap();
        fetched.limits.idle = Duration::from_millis(300);
        let place = std::sync::Arc::new(tokio::sync::Semaphore::new(1));
        let held = place.clone().try_acquire_owned().unwrap();
        let parts = fetched.into_parts(Some(held));
        futures_util::pin_mut!(parts);
        use futures_util::StreamExt;
        assert!(parts.next().await.unwrap().is_ok());
        // The browser reads no more: within its idle time the server lets go
        // of the file upstream and of the browser's place.
        tokio::time::timeout(Duration::from_secs(10), let_go)
            .await
            .expect("the server kept the file upstream")
            .unwrap();
        assert_eq!(place.available_permits(), 1);
        // What was read ahead comes, then an error: never a whole file.
        let mut ended_in_error = false;
        while let Some(part) = parts.next().await {
            if part.is_err() {
                ended_in_error = true;
                break;
            }
        }
        assert!(ended_in_error);
    }

    #[test]
    fn a_part_must_be_the_one_asked_for() {
        let from = |start, end| Asked::From(start, end);
        assert!(part_matches("bytes 2-5/10", from(2, Some(5)), Some(4)));
        assert!(part_matches("bytes 2-3/10", from(2, Some(5)), None));
        assert!(part_matches("bytes 2-9/*", from(2, None), Some(8)));
        assert!(part_matches("bytes 6-9/10", Asked::Last(4), Some(4)));
        for (range, asked, length) in [
            ("bytes 3-5/10", from(2, Some(5)), None),
            ("bytes 2-6/10", from(2, Some(5)), None),
            ("bytes 2-5/10", from(2, Some(5)), Some(9)),
            ("bytes 5-2/10", from(5, None), None),
            ("bytes 2-10/10", from(2, None), None),
            ("bytes 5-9/10", Asked::Last(4), None),
            ("bytes 5-8/10", Asked::Last(4), None),
            ("bits 2-5/10", from(2, Some(5)), None),
            ("bytes */10", from(2, Some(5)), None),
        ] {
            assert!(!part_matches(range, asked, length), "{range} {asked:?}");
        }
    }

    #[tokio::test]
    async fn past_the_end_the_length_is_passed_on() {
        let (address, _requests) = stand_in(|_| {
            reply(
                "416 Range Not Satisfiable",
                "Content-Range: bytes */10\r\n",
                b"",
            )
        })
        .await;
        let client = crate::transport::linked_client_where(None, false).unwrap();
        let fetched = fetch_from(
            &client,
            &format!("http://{address}/v.mp4"),
            Some("bytes=20-"),
            false,
        )
        .await
        .unwrap();
        assert_eq!(fetched.status, 416);
        assert_eq!(fetched.content_range.as_deref(), Some("bytes */10"));
    }

    #[tokio::test]
    async fn a_part_other_than_the_one_asked_for_is_refused() {
        let (address, _requests) = stand_in(|_| {
            reply(
                "206 Partial Content",
                "Content-Type: video/mp4\r\nContent-Range: bytes 0-3/10\r\n",
                b"0123",
            )
        })
        .await;
        let client = crate::transport::linked_client_where(None, false).unwrap();
        let failure = fetch_from(
            &client,
            &format!("http://{address}/v.mp4"),
            Some("bytes=2-5"),
            false,
        )
        .await
        .err()
        .unwrap();
        assert_eq!(failure.code, ErrorCode::Network);
    }

    #[tokio::test]
    async fn a_redirect_away_from_the_hosts_is_refused() {
        let (address, mut requests) = stand_in(|line| {
            if line.starts_with("GET /start") {
                reply("302 Found", "Location: https://10.0.0.1/a.jpg\r\n", b"")
            } else {
                reply("200 OK", "Content-Type: image/jpeg\r\n", b"x")
            }
        })
        .await;
        let client = crate::transport::linked_client_where(None, false).unwrap();
        let failure = fetch_from(&client, &format!("http://{address}/start"), None, false)
            .await
            .err()
            .unwrap();
        assert_eq!(failure.code, ErrorCode::Insecure);
        assert!(requests.recv().await.unwrap().starts_with("GET /start"));
        assert!(requests.try_recv().is_err());
    }

    #[tokio::test]
    async fn a_redirect_on_the_hosts_is_followed_with_the_range() {
        let (address, mut requests) = stand_in(|line| {
            if line.starts_with("GET /start") {
                reply("302 Found", "Location: /video.mp4\r\n", b"")
            } else {
                reply(
                    "206 Partial Content",
                    "Content-Type: video/mp4\r\nContent-Range: bytes 2-5/10\r\n",
                    b"2345",
                )
            }
        })
        .await;
        let client = crate::transport::linked_client_where(None, false).unwrap();
        let fetched = fetch_from(
            &client,
            &format!("http://{address}/start"),
            Some("bytes=2-5"),
            false,
        )
        .await
        .unwrap();
        assert_eq!(fetched.status, 206);
        assert_eq!(fetched.content_type, "video/mp4");
        assert_eq!(fetched.content_range.as_deref(), Some("bytes 2-5/10"));
        assert_eq!(fetched.whole().await.unwrap(), b"2345");
        let first = requests.recv().await.unwrap().to_ascii_lowercase();
        let second = requests.recv().await.unwrap().to_ascii_lowercase();
        assert!(first.contains("range: bytes=2-5"), "{first}");
        assert!(second.starts_with("get /video.mp4") && second.contains("range: bytes=2-5"));
        for request in [first, second] {
            assert!(!request.contains("cookie") && !request.contains("referer"));
            assert!(!request.contains("authorization"));
        }
    }

    #[tokio::test]
    async fn what_a_card_does_not_show_is_refused() {
        let (address, _requests) = stand_in(|line| {
            if line.contains("svg") {
                reply("200 OK", "Content-Type: image/svg+xml\r\n", b"<svg/>")
            } else {
                reply("200 OK", "Content-Type: text/html\r\n", b"<p>")
            }
        })
        .await;
        let client = crate::transport::linked_client_where(None, false).unwrap();
        for path in ["a.svg", "a.html"] {
            let failure = fetch_from(&client, &format!("http://{address}/{path}"), None, false)
                .await
                .err()
                .unwrap();
            assert_eq!(failure.code, ErrorCode::Insecure, "{path}");
        }
    }

    #[tokio::test]
    async fn a_picture_past_its_size_is_refused_said_or_sent() {
        let big = vec![b'x'; (PICTURE.bytes + 1) as usize];
        let body = big.clone();
        let (address, _requests) = stand_in(move |line| {
            if line.contains("said") {
                reply("200 OK", "Content-Type: image/png\r\n", &body)
            } else {
                // No length said: the body runs past the size.
                let mut r =
                    b"HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nConnection: close\r\n\r\n"
                        .to_vec();
                r.extend_from_slice(&body);
                r
            }
        })
        .await;
        let client = crate::transport::linked_client_where(None, false).unwrap();
        let said = fetch_from(&client, &format!("http://{address}/said.png"), None, false).await;
        assert!(said.is_err());
        let sent = fetch_from(&client, &format!("http://{address}/sent.png"), None, false)
            .await
            .unwrap();
        assert!(sent.whole().await.is_err());
    }

    #[tokio::test]
    async fn a_body_that_stops_coming_fails_in_its_time() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = socket.read(&mut buf).await;
            let _ = socket
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: 10\r\n\r\nab",
                )
                .await;
            tokio::time::sleep(Duration::from_secs(3600)).await;
        });
        let client = crate::transport::linked_client_where(None, false).unwrap();
        let mut fetched = fetch_from(&client, &format!("http://{address}/slow.png"), None, false)
            .await
            .unwrap();
        fetched.limits.idle = Duration::from_millis(200);
        assert!(fetched.next_part().await.unwrap().is_some());
        assert!(fetched.next_part().await.is_err());
    }

    #[tokio::test]
    async fn every_request_goes_through_the_proxy() {
        // The proxy stands in for FxTwitter's hosts too: a plain http proxy
        // gets the whole address in its request line.
        let (proxy, mut requests) = stand_in(|_| {
            reply(
                "200 OK",
                "Content-Type: application/json\r\n",
                br#"{"code":200}"#,
            )
        })
        .await;
        let client =
            crate::transport::linked_client_where(Some(format!("http://{proxy}")), true).unwrap();
        let url = Url::parse("http://api.fxtwitter.invalid/someone").unwrap();
        let ask = Ask {
            url,
            range: None,
            json: true,
        };
        let allowed = |u: &Url| {
            if u.host_str() == Some("api.fxtwitter.invalid") {
                Ok(())
            } else {
                Err(LinkedRefused)
            }
        };
        // No name checked here: the stand-in's name resolves nowhere.
        let fetched = fetch(&client, ask, allowed, false).await.unwrap();
        assert_eq!(fetched.whole().await.unwrap(), br#"{"code":200}"#);
        let request = requests.recv().await.unwrap();
        assert!(
            request.starts_with("GET http://api.fxtwitter.invalid/someone "),
            "{request}"
        );
    }

    #[tokio::test]
    async fn through_a_proxy_a_name_on_this_device_is_refused_here() {
        let (proxy, mut requests) = stand_in(|_| reply("200 OK", "", b"")).await;
        let client =
            crate::transport::linked_client_where(Some(format!("http://{proxy}")), true).unwrap();
        let url = Url::parse("https://localhost/a.jpg").unwrap();
        let ask = Ask {
            url,
            range: None,
            json: false,
        };
        // `fetch` with `check_names`, as the backend does through a proxy:
        // the name resolves to this device, so nothing is sent.
        let failure = fetch(&client, ask, |_| Ok(()), true).await.err().unwrap();
        assert_eq!(failure.code, ErrorCode::Insecure);
        assert!(requests.try_recv().is_err());
    }
}
