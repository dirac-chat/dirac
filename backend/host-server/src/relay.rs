//! Element Call's own requests, when calls go through the server
//! ([`Calls::Relay`](crate::config::Calls::Relay)): the script the server
//! puts in Element Call's frame ([`FRAME_SCRIPT`]) sends what the frame
//! would send to a call service (its JWT service), a call's server (its
//! SFU) or the homeserver to this server instead, which sends it on from
//! its own address:
//!
//! - `/_dirac/relay?to=<address>&account=<MXID>`: a request, answered with
//!   the answer's status and body, as JSON or plain text;
//! - `/_dirac/relay/socket?to=<address>`: a WebSocket, the SFU's signaling.
//!
//! Only what a call needs passes: a token request to a call service (a
//! `POST` whose path ends in `/sfu/get`, `/get_token` or
//! `/delegate_delayed_leave`), the account's own homeserver's call
//! endpoints, and, at an SFU that a token answer passed on here named, its
//! signaling and its checks. Nothing else, so that the route cannot carry
//! anything else the page might send. An address on loopback or a private
//! network is reached only for the account's own homeserver, which the
//! server reaches anyway, its own call services (those the homeserver
//! names) and the SFUs those name, or with
//! [`Config::relay_private`](crate::Config::relay_private): a call service
//! another participant names cannot make the server reach into the network
//! it runs in. Nothing of the browser's goes along: no cookie,
//! no address, only the type, the accepted types and the authorization of
//! the request.

use std::{
    collections::{HashMap, HashSet},
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Extension,
    body::Body,
    extract::{
        Query, State, WebSocketUpgrade,
        ws::{self, WebSocket},
    },
    http::{HeaderMap, HeaderValue, Method, Response, StatusCode, header},
    response::IntoResponse,
};
use futures_util::{SinkExt, StreamExt};
use matrix_sdk::reqwest;
use serde::Deserialize;
use tokio_tungstenite::tungstenite;

use crate::{Server, Session, config::public, socket::CLOSE_WITHIN, web};

/// The script the server puts first in Element Call's frame when calls go
/// through it.
pub const FRAME_SCRIPT: &str = include_str!("call-relay.js");

/// The address the frame loads [`FRAME_SCRIPT`] from.
pub const FRAME_SCRIPT_PATH: &str = "/_dirac/call-relay.js";

/// TURN relay credentials for Element Call's frame.
pub struct TurnIce {
    pub port: u16,
    pub username: String,
    pub credential: String,
}

/// What the server puts first in the `<head>` of Element Call's page: the
/// script that makes the frame use the relays, and its settings. With
/// `turn` (calls through the server), the call's media goes through that
/// TURN relay only, at `host`, with a user name and password for this
/// browser (no `host`: the frame makes no peer connection); without, the
/// media goes to the call's server directly.
pub fn frame_head(turn: Option<TurnIce>, host: Option<&str>) -> String {
    let relay = turn.as_ref().zip(host).map(|(turn, host)| {
        serde_json::json!({
            "urls": [format!("turn:{host}:{}?transport=udp", turn.port)],
            "username": turn.username,
            "credential": turn.credential,
        })
    });
    let mode = if turn.is_some() { "relay" } else { "direct" };
    let settings = serde_json::json!({ "media": mode, "turn": relay }).to_string();
    let attribute = settings
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    format!(
        "<meta name=\"dirac-call-relay\" content=\"{attribute}\" /><script src=\"{FRAME_SCRIPT_PATH}\"></script>"
    )
}

/// `/_dirac/call-relay.js`: [`FRAME_SCRIPT`].
pub async fn frame_script() -> Response<Body> {
    let mut response = Response::new(Body::from(FRAME_SCRIPT));
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/javascript; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    response
}

/// Whether the browser says that a script of this server's page sent the
/// request and reads the answer, as the frame's does: not another site, and
/// not an address that is opened, framed or loaded as part of a page.
fn from_a_script_of_this_server(headers: &HeaderMap) -> bool {
    let says = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    says("sec-fetch-site") == Some("same-origin")
        && says("sec-fetch-dest") == Some("empty")
        && says("sec-fetch-mode").is_some_and(|mode| mode != "navigate")
}

/// The type an answer is passed back as: JSON where it says so, else plain
/// text. The frame reads nothing else.
fn passed_type(said: Option<&HeaderValue>) -> &'static str {
    let json = said
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("application/json"));
    if json {
        "application/json"
    } else {
        "text/plain; charset=utf-8"
    }
}

/// The most of a request body passed on: a token request is far smaller.
const MAX_REQUEST: usize = 64 * 1024;
/// The most of an answer passed back.
const MAX_ANSWER: usize = 1024 * 1024;
/// How long a request may take.
const PATIENCE: Duration = Duration::from_secs(30);
/// How long the account's own call services are kept before they are asked
/// for again.
const OWN_SERVICES_KEPT: Duration = Duration::from_secs(10 * 60);

/// The token endpoints of call services (JWT services), by the end of their
/// path.
const TOKEN_ENDPOINTS: [&str; 3] = ["/sfu/get", "/get_token", "/delegate_delayed_leave"];

/// What may be asked of the account's homeserver: its versions, and its
/// call endpoints.
fn homeserver_call_path(method: &Method, path: &str) -> bool {
    (method == Method::GET && path == "/_matrix/client/versions")
        || path.starts_with("/_matrix/client/unstable/io.element.msc4195/")
        || path.starts_with("/_matrix/client/unstable/org.matrix.msc4143/")
        || path.starts_with("/_matrix/client/v1/rtc/")
}

/// The origin of an address, as `scheme://host:port`, with a WebSocket's
/// scheme as its HTTP twin, so that an SFU's signaling and its checks
/// match.
fn origin_of(url: &url::Url) -> Option<String> {
    let scheme = match url.scheme() {
        "https" | "wss" => "https",
        "http" | "ws" => "http",
        _ => return None,
    };
    let host = url.host_str()?;
    let port = url.port_or_known_default()?;
    Some(format!("{scheme}://{host}:{port}"))
}

/// Where an SFU is: its origin, and the path it is under there, which many
/// share with other services (`/livekit/sfu`), empty at the root.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Sfu {
    origin: String,
    base: String,
}

impl Sfu {
    fn of(url: &url::Url) -> Option<Self> {
        let path = url.path();
        Some(Self {
            origin: origin_of(url)?,
            base: path.strip_suffix('/').unwrap_or(path).to_owned(),
        })
    }

    /// Whether `url` is this SFU's signaling or one of its checks: `/rtc`
    /// and what is below it, under the SFU's own path.
    fn signals_at(&self, origin: &str, path: &str) -> bool {
        self.origin == origin
            && path
                .strip_prefix(self.base.as_str())
                .and_then(|rest| rest.strip_prefix("/rtc"))
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    }

    /// Whether a frame may ask for `path` there: the signaling's own checks,
    /// or the regions of a hosted SFU, which are at the root whatever its
    /// path.
    fn answers_at(&self, origin: &str, path: &str) -> bool {
        self.signals_at(origin, path) || (self.origin == origin && path == "/settings/regions")
    }
}

pub struct Relay {
    /// For addresses that passed the checks, private ones included.
    open: reqwest::Client,
    /// For the rest: reaches public addresses only.
    public: reqwest::Client,
    /// The SFUs that token answers passed on here named.
    sfus: Mutex<HashSet<Sfu>>,
    /// Of those, the ones the account's own call services named, which may
    /// be on a private address.
    own_sfus: Mutex<HashSet<Sfu>>,
    /// Each account's own call services, by origin, and when they were
    /// asked.
    own_services: Mutex<HashMap<String, (Instant, HashSet<String>)>>,
    allow_private: bool,
}

/// Resolves names to public addresses only: a name that leads into the
/// server's own network is as if it had no address.
struct PublicOnly;

impl reqwest::dns::Resolve for PublicOnly {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_owned();
        Box::pin(async move {
            let found: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
                .await?
                .filter(|addr| public(addr.ip()))
                .collect();
            if found.is_empty() {
                return Err(format!("{host} has no public address").into());
            }
            Ok(Box::new(found.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

impl Relay {
    pub fn new(allow_private: bool) -> Result<Self, String> {
        let builder = || {
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(PATIENCE)
                .no_proxy()
        };
        let open = builder()
            .build()
            .map_err(|e| format!("the call relay could not start: {e}"))?;
        let public = builder()
            .dns_resolver(Arc::new(PublicOnly))
            .build()
            .map_err(|e| format!("the call relay could not start: {e}"))?;
        Ok(Self {
            open,
            public,
            sfus: Mutex::default(),
            own_sfus: Mutex::default(),
            own_services: Mutex::default(),
            allow_private,
        })
    }

    /// Whether `origin` is one of the account's own call services.
    async fn own_service(
        &self,
        backend: &dirac_core::Backend,
        account: &str,
        origin: &str,
    ) -> bool {
        let kept = self
            .own_services
            .lock()
            .unwrap()
            .get(account)
            .filter(|(asked, _)| asked.elapsed() < OWN_SERVICES_KEPT)
            .map(|(_, origins)| origins.contains(origin));
        if let Some(own) = kept {
            return own;
        }
        let origins: HashSet<String> = backend
            .call_services(account)
            .await
            .unwrap_or_default()
            .iter()
            .filter_map(|url| url::Url::parse(url).ok())
            .filter_map(|url| origin_of(&url))
            .collect();
        let own = origins.contains(origin);
        self.own_services
            .lock()
            .unwrap()
            .insert(account.to_owned(), (Instant::now(), origins));
        own
    }

    /// Whether an SFU a token answer named has what `is` asks for, and if so
    /// whether one the account's own call services named has.
    fn sfu(&self, is: impl Fn(&Sfu) -> bool) -> Option<bool> {
        let known = self.sfus.lock().unwrap().iter().any(&is);
        known.then(|| self.own_sfus.lock().unwrap().iter().any(&is))
    }

    /// Learns the SFU a token answer names (`url`), as one of the account's
    /// own when `own`.
    fn learn_sfu(&self, answer: &[u8], own: bool) {
        let Ok(answer) = serde_json::from_slice::<serde_json::Value>(answer) else {
            return;
        };
        let Some(sfu) = answer
            .get("url")
            .and_then(|url| url.as_str())
            .and_then(|url| url::Url::parse(url).ok())
            .as_ref()
            .and_then(Sfu::of)
        else {
            return;
        };
        if own {
            self.own_sfus.lock().unwrap().insert(sfu.clone());
        }
        self.sfus.lock().unwrap().insert(sfu);
    }

    /// Whether `ip`, an address a request names itself, may be reached.
    fn reachable(&self, ip: IpAddr) -> bool {
        self.allow_private || public(ip)
    }
}

/// What the frame asks to have sent on.
#[derive(Deserialize)]
pub struct Target {
    to: String,
    account: Option<String>,
}

/// What kind of address a request goes to.
#[derive(Debug, PartialEq, Eq)]
enum Kind {
    /// A call service's token endpoint.
    CallService,
    /// The account's own homeserver.
    Homeserver,
    /// An SFU a token answer named.
    Sfu,
}

/// What a request of `method` to `path` asks of: a call service's token
/// endpoint, the homeserver's call endpoints, or, with `of_sfu`, an SFU's
/// checks. A call service and an SFU may be on the homeserver's own origin.
/// None when it is not a call's request.
fn kind_of(method: &Method, path: &str, at_homeserver: bool, of_sfu: bool) -> Option<Kind> {
    if *method == Method::POST && TOKEN_ENDPOINTS.iter().any(|end| path.ends_with(end)) {
        Some(Kind::CallService)
    } else if at_homeserver && homeserver_call_path(method, path) {
        Some(Kind::Homeserver)
    } else if *method == Method::GET && of_sfu {
        Some(Kind::Sfu)
    } else {
        None
    }
}

fn refuse(why: &'static str) -> Response<Body> {
    web::status(StatusCode::FORBIDDEN, why)
}

/// `/_dirac/relay`: a request of Element Call's, sent on.
pub async fn route(
    State(server): State<Arc<Server>>,
    Query(target): Query<Target>,
    method: Method,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response<Body> {
    let Some(relay) = &server.relay else {
        return web::status(StatusCode::NOT_FOUND, "calls do not go through this server");
    };
    if !from_a_script_of_this_server(&headers) {
        return refuse("not a request of this server's page");
    }
    let Ok(url) = url::Url::parse(&target.to) else {
        return refuse("not an address");
    };
    let Some(origin) = origin_of(&url) else {
        return refuse("not a web address");
    };
    if !url.username().is_empty() || url.password().is_some() {
        return refuse("an address with a user name");
    }
    if body.len() > MAX_REQUEST {
        return web::status(StatusCode::PAYLOAD_TOO_LARGE, "too large for a call");
    }
    let path = url.path();
    let homeserver = target
        .account
        .as_deref()
        .and_then(|account| server.backend.homeserver(account))
        .and_then(|homeserver| url::Url::parse(&homeserver).ok())
        .as_ref()
        .and_then(origin_of);
    let at_homeserver = homeserver.as_deref() == Some(origin.as_str());
    let sfu = relay.sfu(|sfu| sfu.answers_at(&origin, path));
    let Some(kind) = kind_of(&method, path, at_homeserver, sfu.is_some()) else {
        return refuse("not a call request");
    };
    let literal = url.host().and_then(|host| match host {
        url::Host::Ipv4(ip) => Some(IpAddr::V4(ip)),
        url::Host::Ipv6(ip) => Some(IpAddr::V6(ip)),
        url::Host::Domain(_) => None,
    });
    let own = match (&kind, target.account.as_deref()) {
        (Kind::Homeserver, _) => true,
        (Kind::CallService, _) if at_homeserver => true,
        (Kind::CallService, Some(account)) => {
            relay.own_service(&server.backend, account, &origin).await
        }
        (Kind::Sfu, _) => sfu == Some(true),
        _ => false,
    };
    let open = own || relay.allow_private;
    if !open && literal.is_some_and(|ip| !relay.reachable(ip)) {
        return refuse("a private address");
    }
    let client = if open { &relay.open } else { &relay.public };
    let mut request = client.request(method.clone(), url.clone());
    for name in [header::CONTENT_TYPE, header::ACCEPT, header::AUTHORIZATION] {
        if let Some(value) = headers.get(&name) {
            request = request.header(name, value);
        }
    }
    if !body.is_empty() {
        request = request.body(body.to_vec());
    }
    let answer = match request.send().await {
        Ok(answer) => answer,
        Err(error) => {
            // The log names the server; the rest of the address is the call's.
            let error = error.without_url();
            tracing::info!(%error, %origin, "a call request could not be sent on");
            return web::status(StatusCode::BAD_GATEWAY, "the call service did not answer");
        }
    };
    let status = answer.status();
    let passed_as = passed_type(answer.headers().get(header::CONTENT_TYPE));
    if answer
        .content_length()
        .is_some_and(|length| length > MAX_ANSWER as u64)
    {
        return web::status(StatusCode::BAD_GATEWAY, "the answer is too large");
    }
    let mut stream = answer.bytes_stream();
    let mut bytes = Vec::new();
    while let Some(part) = stream.next().await {
        let Ok(part) = part else {
            return web::status(StatusCode::BAD_GATEWAY, "the answer broke off");
        };
        if bytes.len() + part.len() > MAX_ANSWER {
            return web::status(StatusCode::BAD_GATEWAY, "the answer is too large");
        }
        bytes.extend_from_slice(&part);
    }
    if status.is_success() && matches!(kind, Kind::CallService | Kind::Homeserver) {
        relay.learn_sfu(&bytes, own);
    }
    // Of its headers only the type goes along: the answer is another
    // server's, and never a page of this one.
    Response::builder()
        .status(status.as_u16())
        .header(header::CONTENT_TYPE, passed_as)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CONTENT_SECURITY_POLICY, web::NO_PAGE)
        .header("cross-origin-resource-policy", "same-origin")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(bytes))
        .unwrap_or_else(|_| web::status(StatusCode::BAD_GATEWAY, "not an answer"))
}

/// `/_dirac/relay/socket`: an SFU's signaling, carried both ways.
pub async fn socket(
    State(server): State<Arc<Server>>,
    Extension(Session(session)): Extension<Session>,
    Query(target): Query<Target>,
    upgrade: WebSocketUpgrade,
) -> Response<Body> {
    // The guard has checked the request's Origin, as for every socket.
    let Some(relay) = &server.relay else {
        return web::status(StatusCode::NOT_FOUND, "calls do not go through this server");
    };
    let Ok(url) = url::Url::parse(&target.to) else {
        return refuse("not an address");
    };
    if !matches!(url.scheme(), "wss" | "ws") {
        return refuse("not a WebSocket address");
    }
    let (Some(origin), Some(host), Some(port)) =
        (origin_of(&url), url.host_str(), url.port_or_known_default())
    else {
        return refuse("not a WebSocket address");
    };
    let Some(own) = relay.sfu(|sfu| sfu.signals_at(&origin, url.path())) else {
        return refuse("not a call's signaling");
    };
    let host = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_owned();
    let addresses: Vec<SocketAddr> = match tokio::net::lookup_host((host.as_str(), port)).await {
        Ok(found) => found
            .filter(|addr| own || relay.reachable(addr.ip()))
            .collect(),
        Err(_) => Vec::new(),
    };
    let Some(address) = addresses.first().copied() else {
        return web::status(
            StatusCode::BAD_GATEWAY,
            "the call's server has no address to reach",
        );
    };
    let stream = match tokio::time::timeout(PATIENCE, tokio::net::TcpStream::connect(address)).await
    {
        Ok(Ok(stream)) => stream,
        _ => return web::status(StatusCode::BAD_GATEWAY, "the call's server did not answer"),
    };
    let upstream = match tokio::time::timeout(
        PATIENCE,
        tokio_tungstenite::client_async_tls_with_config(url.as_str(), stream, None, None),
    )
    .await
    {
        Ok(Ok((upstream, _))) => upstream,
        Ok(Err(error)) => {
            tracing::info!(%error, "a call's signaling could not be opened");
            return web::status(
                StatusCode::BAD_GATEWAY,
                "the call's server refused the signaling",
            );
        }
        Err(_) => return web::status(StatusCode::BAD_GATEWAY, "the call's server did not answer"),
    };
    let over = server.session_over(session);
    upgrade
        .on_upgrade(move |socket| carry(socket, upstream, over))
        .into_response()
}

/// Carries messages both ways until either side closes or `over` resolves.
async fn carry<S>(
    socket: WebSocket,
    upstream: tokio_tungstenite::WebSocketStream<S>,
    over: impl Future<Output = ()>,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (mut to_page, mut from_page) = socket.split();
    let (mut to_sfu, mut from_sfu) = upstream.split();
    let carrying = async {
        loop {
            tokio::select! {
                message = from_page.next() => {
                    let Some(Ok(message)) = message else { break };
                    let message = match message {
                        ws::Message::Text(text) => tungstenite::Message::text(text.as_str()),
                        ws::Message::Binary(bytes) => tungstenite::Message::binary(bytes),
                        ws::Message::Ping(bytes) => tungstenite::Message::Ping(bytes),
                        ws::Message::Pong(bytes) => tungstenite::Message::Pong(bytes),
                        ws::Message::Close(_) => break,
                    };
                    if to_sfu.send(message).await.is_err() {
                        break;
                    }
                }
                message = from_sfu.next() => {
                    let Some(Ok(message)) = message else { break };
                    let message = match message {
                        tungstenite::Message::Text(text) => ws::Message::Text(text.as_str().into()),
                        tungstenite::Message::Binary(bytes) => ws::Message::Binary(bytes),
                        tungstenite::Message::Ping(bytes) => ws::Message::Ping(bytes),
                        tungstenite::Message::Pong(bytes) => ws::Message::Pong(bytes),
                        tungstenite::Message::Close(_) => break,
                        tungstenite::Message::Frame(_) => continue,
                    };
                    if to_page.send(message).await.is_err() {
                        break;
                    }
                }
            }
        }
    };
    tokio::select! {
        () = carrying => {}
        () = over => {}
    }
    // Neither waits for the other: a page the browser froze reads nothing.
    let _ = tokio::join!(
        tokio::time::timeout(CLOSE_WITHIN, to_page.close()),
        tokio::time::timeout(CLOSE_WITHIN, to_sfu.close()),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media;

    /// What `relay` says of a request to `url`: whether an SFU answers it,
    /// and whether one of the account's own does.
    fn asked(relay: &Relay, url: &str) -> Option<bool> {
        let url = url::Url::parse(url).unwrap();
        let origin = origin_of(&url).unwrap();
        relay.sfu(|sfu| sfu.answers_at(&origin, url.path()))
    }

    /// A page the browser froze reads nothing more of its call: when the
    /// call is over, its server hears so all the same.
    #[tokio::test]
    async fn a_calls_server_hears_its_end_whether_or_not_the_page_reads() {
        const SOON: Duration = Duration::from_secs(5);
        let sfu = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sfu_at = sfu.local_addr().unwrap();
        let (end, ended) = tokio::sync::watch::channel(false);
        let app = axum::Router::new().route(
            "/",
            axum::routing::get(move |upgrade: WebSocketUpgrade| async move {
                let stream = tokio::net::TcpStream::connect(sfu_at).await.unwrap();
                let url = format!("ws://{sfu_at}/rtc");
                let (upstream, _) = tokio_tungstenite::client_async(url, stream).await.unwrap();
                upgrade.on_upgrade(move |socket| async move {
                    let mut ended = ended.clone();
                    let over = async move { drop(ended.wait_for(|ended| *ended).await) };
                    carry(socket, upstream, over).await;
                })
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let page = tokio::spawn(tokio_tungstenite::connect_async(format!("ws://{address}/")));
        let (stream, _) = sfu.accept().await.unwrap();
        let mut sfu = tokio_tungstenite::accept_async(stream).await.unwrap();
        let _page = page.await.unwrap().unwrap();
        // Until nothing more goes through to the page.
        let part = || tungstenite::Message::binary(vec![0; 256 * 1024]);
        while let Ok(sent) =
            tokio::time::timeout(Duration::from_millis(300), sfu.send(part())).await
        {
            sent.unwrap();
        }
        end.send_replace(true);
        let heard = tokio::time::timeout(SOON, sfu.next()).await;
        let heard = heard.expect("the call's server hears the end");
        assert!(!matches!(heard, Some(Ok(message)) if !message.is_close()));
    }

    #[test]
    fn an_sfu_is_known_by_its_origin_whatever_its_scheme() {
        let relay = Relay::new(false).unwrap();
        relay.learn_sfu(br#"{"jwt":"t","url":"wss://sfu.example.org/"}"#, false);
        // Only an SFU the account's own call service named may be private.
        assert_eq!(
            asked(&relay, "https://sfu.example.org/rtc/validate"),
            Some(false)
        );
        assert_eq!(
            asked(&relay, "https://other.example.org/rtc/validate"),
            None
        );
        relay.learn_sfu(br#"{"url":"javascript:alert(1)"}"#, true);
        relay.learn_sfu(b"not json", true);
        assert_eq!(relay.sfus.lock().unwrap().len(), 1);
        relay.learn_sfu(br#"{"url":"ws://10.0.0.7:7880"}"#, true);
        assert_eq!(asked(&relay, "ws://10.0.0.7:7880/rtc"), Some(true));
    }

    #[test]
    fn an_sfu_answers_for_its_signaling_alone_under_its_own_path() {
        for named in [
            "wss://example.org/livekit/sfu",
            "wss://example.org/livekit/sfu/",
        ] {
            let relay = Relay::new(false).unwrap();
            relay.learn_sfu(format!(r#"{{"url":"{named}"}}"#).as_bytes(), true);
            for path in [
                "/livekit/sfu/rtc",
                "/livekit/sfu/rtc?access_token=t",
                "/livekit/sfu/rtc/v1",
                "/livekit/sfu/rtc/v1/validate",
                "/settings/regions",
            ] {
                let url = format!("https://example.org{path}");
                assert_eq!(asked(&relay, &url), Some(true), "{named} {path}");
            }
            for path in [
                "/rtc",
                "/rtc/validate",
                "/livekit/sfu",
                "/livekit/sfu/",
                "/livekit/sfu/rtcx",
                "/livekit/sfu/admin",
                "/livekit/sfu/rtc/../admin",
                "/livekit/sfu/rtc/%2e%2e/admin",
                "/livekit/sfux/rtc",
                "/livekit/sfu/settings/regions",
                "/settings",
            ] {
                let url = format!("https://example.org{path}");
                assert_eq!(asked(&relay, &url), None, "{named} {path}");
            }
            // The regions are asked for, never signaled with.
            let sfu = relay.sfus.lock().unwrap().iter().next().unwrap().clone();
            assert!(!sfu.signals_at("https://example.org:443", "/settings/regions"));
        }
        // Another service's word for a place beside an own SFU makes that
        // place none of the account's own.
        let relay = Relay::new(false).unwrap();
        relay.learn_sfu(br#"{"url":"ws://10.0.0.7/livekit/sfu"}"#, true);
        relay.learn_sfu(br#"{"url":"ws://10.0.0.7/other"}"#, false);
        assert_eq!(asked(&relay, "http://10.0.0.7/livekit/sfu/rtc"), Some(true));
        assert_eq!(asked(&relay, "http://10.0.0.7/other/rtc"), Some(false));
    }

    #[test]
    fn only_call_endpoints_of_the_homeserver_pass() {
        assert!(homeserver_call_path(
            &Method::GET,
            "/_matrix/client/versions"
        ));
        assert!(homeserver_call_path(
            &Method::POST,
            "/_matrix/client/unstable/io.element.msc4195/rtc/livekit/delegate_delayed_leave"
        ));
        assert!(!homeserver_call_path(
            &Method::GET,
            "/_matrix/client/v3/sync"
        ));
        assert!(!homeserver_call_path(
            &Method::POST,
            "/_matrix/client/versions"
        ));
        assert!(!homeserver_call_path(
            &Method::PUT,
            "/_matrix/client/v3/rooms/x/send/m.room.message/1"
        ));
    }

    #[test]
    fn token_requests_pass_wherever_the_call_service_is() {
        let post = Method::POST;
        let get = Method::GET;
        // A call service under the homeserver's own address.
        assert_eq!(
            kind_of(&post, "/livekit/jwt/sfu/get", true, false),
            Some(Kind::CallService)
        );
        assert_eq!(
            kind_of(&post, "/get_token", false, false),
            Some(Kind::CallService)
        );
        assert_eq!(
            kind_of(&get, "/_matrix/client/versions", true, false),
            Some(Kind::Homeserver)
        );
        assert_eq!(kind_of(&get, "/_matrix/client/v3/sync", true, false), None);
        assert_eq!(kind_of(&get, "/rtc/validate", false, true), Some(Kind::Sfu));
        assert_eq!(kind_of(&get, "/rtc/validate", false, false), None);
        assert_eq!(kind_of(&post, "/rtc/validate", false, true), None);
        // An SFU under the homeserver's own address.
        assert_eq!(
            kind_of(&get, "/livekit/sfu/rtc/validate", true, true),
            Some(Kind::Sfu)
        );
        assert_eq!(
            kind_of(&get, "/livekit/sfu/rtc/validate", true, false),
            None
        );
    }

    #[tokio::test]
    async fn names_leading_into_the_network_resolve_to_nothing() {
        use reqwest::dns::Resolve;
        let name: reqwest::dns::Name = "localhost".parse().unwrap();
        assert!(PublicOnly.resolve(name).await.is_err());
    }

    /// A page elsewhere, whose every answer is of the type its query asks
    /// for (`as`), with headers of its own.
    async fn elsewhere() -> String {
        async fn answer(uri: axum::http::Uri) -> Response<Body> {
            let kind = media::asked(uri.query(), "as").unwrap_or_default();
            let status = media::asked(uri.query(), "status").unwrap_or("200".to_owned());
            let mut answer = Response::builder()
                .status(status.parse::<u16>().unwrap())
                .header("set-cookie", "dirac-desktop=theirs; Path=/")
                .header("refresh", "0; url=/")
                .header("location", "/")
                .header("content-disposition", "inline")
                .header("access-control-allow-origin", "*")
                .header("clear-site-data", "\"*\"")
                .header("content-security-policy", "script-src *");
            if !kind.is_empty() {
                answer = answer.header(header::CONTENT_TYPE, kind);
            }
            answer.body(Body::from(PAGE)).unwrap()
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        // An SFU's signaling, under a path: it says back what it is told.
        async fn signaling(upgrade: WebSocketUpgrade) -> Response<Body> {
            upgrade.on_upgrade(|mut socket| async move {
                while let Some(Ok(message)) = socket.next().await {
                    if socket.send(message).await.is_err() {
                        break;
                    }
                }
            })
        }
        let app = axum::Router::new()
            .route("/livekit/sfu/rtc/v1", axum::routing::any(signaling))
            .fallback(answer);
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        origin
    }

    const PAGE: &str = "<!doctype html><script>document.title = 'ran'</script>";

    /// What comes back is an answer to the frame's own request and nothing
    /// else: never a page, whatever it says it is, and none of its headers.
    /// The SFU is at its address's root and, for the desktop app's tabs as
    /// for a server, under a path.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_answer_is_never_a_page_of_this_server() {
        let dir = std::env::temp_dir().join(format!("dirac-{}", dirac_core::util::random_id()));
        let host = Arc::new(dirac_core::host::native::DirHost::new(
            dir.join("data"),
            "Dirac test",
        ));
        let backend = dirac_core::Backend::start(host.clone()).await.unwrap();
        let assets: web::Assets =
            Arc::new(|path| (path == "index.html").then(|| b"<html><head></head></html>".to_vec()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = Server::for_tabs(
            backend.clone(),
            host,
            &dir.join("tabs"),
            address.port(),
            assets,
        )
        .unwrap();
        let there = elsewhere().await;
        let relay = server.relay.as_ref().unwrap();
        relay.learn_sfu(format!(r#"{{"url":"{there}"}}"#).as_bytes(), true);
        relay.learn_sfu(
            format!(r#"{{"url":"{there}/livekit/sfu"}}"#).as_bytes(),
            true,
        );
        relay.own_services.lock().unwrap().insert(
            "@a:example.org".to_owned(),
            (Instant::now(), HashSet::from([there.clone()])),
        );
        let tabs = server.tabs().unwrap();
        let origin = tabs.origin();
        let cookie = format!("{}={}", tabs.cookie_name(false), server.auth.new_session());
        let client = reqwest::Client::builder()
            .resolve(tabs.name(), address)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(crate::serve_tabs(server.clone(), listener, async move {
            let _ = stopped.await;
        }));
        let ask = async |method: Method, path: &str, mode: &str, dest: &str| {
            let to: String =
                url::form_urlencoded::byte_serialize(format!("{there}{path}").as_bytes()).collect();
            client
                .request(
                    method,
                    format!("{origin}/_dirac/relay?to={to}&account=%40a%3Aexample.org"),
                )
                .header("cookie", &cookie)
                .header("origin", &origin)
                .header("sec-fetch-site", "same-origin")
                .header("sec-fetch-mode", mode)
                .header("sec-fetch-dest", dest)
                .send()
                .await
                .unwrap()
        };

        // The frame's requests get the answer's status and body, as JSON or
        // as plain text.
        for (path, status, kind) in [
            (
                "/rtc/validate?as=text/html",
                200,
                "text/plain; charset=utf-8",
            ),
            (
                "/rtc/validate?as=image/svg%2Bxml",
                200,
                "text/plain; charset=utf-8",
            ),
            (
                "/rtc/v1/validate?as=text/javascript",
                200,
                "text/plain; charset=utf-8",
            ),
            ("/rtc/validate", 200, "text/plain; charset=utf-8"),
            (
                "/rtc/validate?as=text/html&status=401",
                401,
                "text/plain; charset=utf-8",
            ),
            (
                "/rtc/validate?as=text/html&status=302",
                302,
                "text/plain; charset=utf-8",
            ),
            (
                "/livekit/sfu/rtc/v1/validate?as=text/html&status=401",
                401,
                "text/plain; charset=utf-8",
            ),
            (
                "/settings/regions?as=application/json",
                200,
                "application/json",
            ),
            (
                "/settings/regions?as=Application/JSON;%20charset=utf-8",
                200,
                "application/json",
            ),
            (
                "/settings/regions?as=application/jsonx",
                200,
                "text/plain; charset=utf-8",
            ),
            ("/sfu/get?as=text/html", 200, "text/plain; charset=utf-8"),
            (
                "/sfu/get?as=application/json&status=400",
                400,
                "application/json",
            ),
        ] {
            let method = if path.starts_with("/sfu") {
                Method::POST
            } else {
                Method::GET
            };
            let answer = ask(method, path, "cors", "empty").await;
            assert_eq!(answer.status().as_u16(), status, "{path}");
            let headers = answer.headers().clone();
            assert_eq!(headers[header::CONTENT_TYPE], kind, "{path}");
            assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
            let policies: Vec<_> = headers
                .get_all(header::CONTENT_SECURITY_POLICY)
                .iter()
                .collect();
            assert_eq!(policies, [web::NO_PAGE], "{path}");
            for name in [
                "set-cookie",
                "refresh",
                "location",
                "content-disposition",
                "access-control-allow-origin",
                "clear-site-data",
            ] {
                assert!(!headers.contains_key(name), "{path}: {name}");
            }
            assert_eq!(answer.text().await.unwrap(), PAGE);
        }

        // An address opened, framed or loaded as part of a page.
        for (mode, dest) in [
            ("navigate", "document"),
            ("navigate", "iframe"),
            ("navigate", "empty"),
            ("no-cors", "script"),
            ("no-cors", "image"),
            ("cors", "style"),
            ("same-origin", "worker"),
        ] {
            for path in ["/rtc/validate", "/livekit/sfu/rtc/validate"] {
                let answer = ask(Method::GET, &format!("{path}?as=text/html"), mode, dest).await;
                assert_eq!(answer.status().as_u16(), 403, "{mode} {dest}");
                assert_ne!(answer.text().await.unwrap(), PAGE);
            }
        }

        // The signaling under the path goes both ways; beside it none opens.
        let open = async |path: &str| {
            use tungstenite::client::IntoClientRequest;
            let to: String = url::form_urlencoded::byte_serialize(
                format!("{}{path}", there.replace("http:", "ws:")).as_bytes(),
            )
            .collect();
            let mut request = format!("ws://{address}/_dirac/relay/socket?to={to}")
                .into_client_request()
                .unwrap();
            let headers = request.headers_mut();
            let host = origin.strip_prefix("http://").unwrap();
            headers.insert("host", host.parse().unwrap());
            headers.insert("origin", origin.parse().unwrap());
            headers.insert("cookie", cookie.parse().unwrap());
            tokio_tungstenite::connect_async(request).await
        };
        let (mut socket, _) = open("/livekit/sfu/rtc/v1?access_token=t").await.unwrap();
        socket
            .send(tungstenite::Message::text("offer"))
            .await
            .unwrap();
        let said = socket.next().await.unwrap().unwrap();
        assert_eq!(said, tungstenite::Message::text("offer"));
        for path in ["/livekit/sfu", "/livekit/other/rtc", "/settings/regions"] {
            match open(path).await {
                Err(tungstenite::Error::Http(refused)) => assert_eq!(refused.status(), 403),
                other => panic!("{path}: {other:?}"),
            }
        }
        let _ = stop.send(());
        backend.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }
}
