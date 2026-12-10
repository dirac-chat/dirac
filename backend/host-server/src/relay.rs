//! Element Call's own requests, when calls go through the server
//! ([`Calls::Relay`](crate::config::Calls::Relay)): the script the server
//! puts in Element Call's frame ([`FRAME_SCRIPT`]) sends what the frame
//! would send to a call service (its JWT service), a call's server (its
//! SFU) or the homeserver to this server instead, which sends it on from
//! its own address:
//!
//! - `/_dirac/relay?to=<address>&account=<MXID>`: a request, answered with
//!   the answer's status, type and body;
//! - `/_dirac/relay/socket?to=<address>`: a WebSocket, the SFU's signaling.
//!
//! Only what a call needs passes: a token request to a call service (a
//! `POST` whose path ends in `/sfu/get`, `/get_token` or
//! `/delegate_delayed_leave`), the account's own homeserver's call
//! endpoints, and, at an SFU that a token answer passed on here named, its
//! signaling and its checks. Nothing else, so that the route cannot carry
//! anything else the page might send. An address on loopback or a private
//! network is reached only with [`Config::relay_private`]
//! (crate::Config::relay_private), save the account's homeserver, which the
//! server reaches anyway. Nothing of the browser's goes along: no cookie,
//! no address, only the type, the accepted types and the authorization of
//! the request.

use std::{
    collections::HashSet,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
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

use crate::{Server, config::public, turn::Turn, web};

/// The script the server puts first in Element Call's frame when calls go
/// through it.
pub const FRAME_SCRIPT: &str = include_str!("call-relay.js");

/// The address the frame loads [`FRAME_SCRIPT`] from.
pub const FRAME_SCRIPT_PATH: &str = "/_dirac/call-relay.js";

/// What the server puts first in the `<head>` of Element Call's page: the
/// TURN relay a browser is to use, with its user name and password, at
/// `host` (none: the frame makes no peer connection), and the script that
/// makes the frame use the relays.
pub fn frame_head(turn: &Turn, host: Option<&str>) -> String {
    let relay = host.map(|host| {
        let (username, credential) = turn.credentials();
        serde_json::json!({
            "urls": [format!("turn:{host}:{}?transport=udp", turn.port)],
            "username": username,
            "credential": credential,
        })
    });
    let settings = serde_json::json!({ "turn": relay }).to_string();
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

/// Whether the browser says a page of this server sent the request: a
/// request the frame relays is never one another site could make.
fn from_this_server(headers: &HeaderMap) -> bool {
    headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|site| site == "same-origin")
}

/// The most of a request body passed on: a token request is far smaller.
const MAX_REQUEST: usize = 64 * 1024;
/// The most of an answer passed back.
const MAX_ANSWER: usize = 1024 * 1024;
/// How long a request may take.
const PATIENCE: Duration = Duration::from_secs(30);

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

pub struct Relay {
    /// For addresses that passed the checks, private ones included.
    open: reqwest::Client,
    /// For the rest: reaches public addresses only.
    public: reqwest::Client,
    /// The SFUs that token answers passed on here named, by origin.
    sfus: Mutex<HashSet<String>>,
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
            allow_private,
        })
    }

    fn knows_sfu(&self, origin: &str) -> bool {
        self.sfus.lock().unwrap().contains(origin)
    }

    /// Learns the SFU a token answer names (`url`).
    fn learn_sfu(&self, answer: &[u8]) {
        let Ok(answer) = serde_json::from_slice::<serde_json::Value>(answer) else {
            return;
        };
        let Some(origin) = answer
            .get("url")
            .and_then(|url| url.as_str())
            .and_then(|url| url::Url::parse(url).ok())
            .as_ref()
            .and_then(origin_of)
        else {
            return;
        };
        self.sfus.lock().unwrap().insert(origin);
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
enum Kind {
    /// A call service's token endpoint.
    CallService,
    /// The account's own homeserver.
    Homeserver,
    /// An SFU a token answer named.
    Sfu,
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
    if !from_this_server(&headers) {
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
    let kind = if homeserver.as_deref() == Some(origin.as_str()) {
        if !homeserver_call_path(&method, path) {
            return refuse("not a call request");
        }
        Kind::Homeserver
    } else if method == Method::POST && TOKEN_ENDPOINTS.iter().any(|end| path.ends_with(end)) {
        Kind::CallService
    } else if method == Method::GET
        && relay.knows_sfu(&origin)
        && (path.starts_with("/rtc") || path.starts_with("/settings"))
    {
        Kind::Sfu
    } else {
        return refuse("not a call request");
    };
    let literal = url.host().and_then(|host| match host {
        url::Host::Ipv4(ip) => Some(IpAddr::V4(ip)),
        url::Host::Ipv6(ip) => Some(IpAddr::V6(ip)),
        url::Host::Domain(_) => None,
    });
    let open = matches!(kind, Kind::Homeserver) || relay.allow_private;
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
            tracing::info!(%error, "a call request could not be sent on");
            return web::status(StatusCode::BAD_GATEWAY, "the call service did not answer");
        }
    };
    let status = answer.status();
    let kind_of = answer.headers().get(header::CONTENT_TYPE).cloned();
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
        relay.learn_sfu(&bytes);
    }
    let mut response = Response::new(Body::from(bytes));
    *response.status_mut() =
        StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    if let Some(kind) = kind_of {
        response.headers_mut().insert(header::CONTENT_TYPE, kind);
    }
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// `/_dirac/relay/socket`: an SFU's signaling, carried both ways.
pub async fn socket(
    State(server): State<Arc<Server>>,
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
    if !relay.knows_sfu(&origin) || !url.path().starts_with("/rtc") {
        return refuse("not a call's signaling");
    }
    let host = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_owned();
    let addresses: Vec<SocketAddr> = match tokio::net::lookup_host((host.as_str(), port)).await {
        Ok(found) => found.filter(|addr| relay.reachable(addr.ip())).collect(),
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
    let closing = server.closing.subscribe();
    upgrade
        .on_upgrade(move |socket| carry(socket, upstream, closing))
        .into_response()
}

/// Carries messages both ways until either side closes or the server stops.
async fn carry<S>(
    socket: WebSocket,
    upstream: tokio_tungstenite::WebSocketStream<S>,
    mut closing: tokio::sync::watch::Receiver<bool>,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (mut to_page, mut from_page) = socket.split();
    let (mut to_sfu, mut from_sfu) = upstream.split();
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
            _ = closing.changed() => break,
        }
    }
    let _ = to_page.close().await;
    let _ = to_sfu.close().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_sfu_is_known_by_its_origin_whatever_its_scheme() {
        let relay = Relay::new(false).unwrap();
        relay.learn_sfu(br#"{"jwt":"t","url":"wss://sfu.example.org/"}"#);
        assert!(relay.knows_sfu("https://sfu.example.org:443"));
        assert!(!relay.knows_sfu("https://other.example.org:443"));
        relay.learn_sfu(br#"{"url":"javascript:alert(1)"}"#);
        relay.learn_sfu(b"not json");
        assert_eq!(relay.sfus.lock().unwrap().len(), 1);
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

    #[tokio::test]
    async fn names_leading_into_the_network_resolve_to_nothing() {
        use reqwest::dns::Resolve;
        let name: reqwest::dns::Name = "localhost".parse().unwrap();
        assert!(PublicOnly.resolve(name).await.is_err());
    }
}
