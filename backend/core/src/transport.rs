//! How the native backend's HTTP clients reach a homeserver.
//!
//! On Android the app talks to a homeserver over https only, except on the
//! device itself (loopback), as the app did when its WebView made these
//! requests under Android's network security configuration: passwords and
//! access tokens never travel readable. The native client is not under that
//! configuration, so the backend holds the line itself: for the address the
//! user gives, for what discovery and `.well-known` return, for every
//! client's homeserver, and for redirects. The desktop app and the Dirac
//! server also reach a homeserver over http, but only one whose user named it
//! so ([`check_found`]): the sign-in page says so and asks first. A lookup
//! never leads from https to one.
//!
//! On every native host, a 307 or 308 answer to a request that carries a
//! body is followed only to the same origin (scheme, host and port): it makes
//! the client send the same body again, and a body can carry a password, a
//! token or a client secret, whatever endpoint and path prefix it goes to.
//!
//! A picture a message links to, which the user saves, is fetched by a client
//! of its own ([`linked_client`]): never with an account's token, only from
//! public addresses, and over http as well as https, as a browser fetches it.

use dirac_protocol::{BackendError, ErrorCode};
use matrix_sdk::{ClientBuilder, reqwest};
use url::Url;

use crate::error::Result;

/// Whether cleartext to a homeserver off the device is refused here.
pub(crate) const HTTPS_ONLY: bool = cfg!(target_os = "android");

/// What the user sees for a homeserver that would be reached in cleartext.
pub(crate) const NOT_SECURE: &str = "This server does not use a secure connection.";

/// A redirect to an address that is not secure ([`secure`]).
#[derive(Debug)]
pub(crate) struct InsecureRedirect;

impl std::fmt::Display for InsecureRedirect {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(NOT_SECURE)
    }
}

impl std::error::Error for InsecureRedirect {}

/// What the user sees for a request whose body a redirect would have sent
/// to another address.
pub(crate) const REDIRECTED: &str = "The server redirected the sign-in to another address.";

/// A 307 or 308 answer that would send a request's body to another origin.
#[derive(Debug)]
pub(crate) struct CredentialRedirect;

impl std::fmt::Display for CredentialRedirect {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(REDIRECTED)
    }
}

impl std::error::Error for CredentialRedirect {}

/// What the user sees for a server whose lookup leads to a homeserver that
/// would be reached in cleartext.
pub(crate) const FOUND_NOT_SECURE: &str = "The homeserver address provided by this server uses an unencrypted connection. Dirac won’t sign in there.";

fn not_secure() -> BackendError {
    BackendError::new(ErrorCode::Insecure, NOT_SECURE)
}

/// Whether `url` may be reached: https, or http to this device itself.
pub(crate) fn secure(url: &Url) -> bool {
    match url.scheme() {
        "https" => true,
        "http" => match url.host() {
            Some(url::Host::Domain(name)) => name.eq_ignore_ascii_case("localhost"),
            Some(url::Host::Ipv4(address)) => address.is_loopback(),
            Some(url::Host::Ipv6(address)) => address.is_loopback(),
            None => false,
        },
        _ => false,
    }
}

/// Refuses `homeserver` (a URL, or a server name, which is reached over
/// https) where cleartext is refused and the SDK could send a request for
/// it to an address that is not [`secure`].
pub(crate) fn check(homeserver: &str) -> Result<()> {
    check_where(HTTPS_ONLY, homeserver)
}

/// Refuses `homeserver`, which looking up `server` (what the user typed) led
/// to, where it is not [`secure`] and the user did not name an http address
/// themselves.
pub(crate) fn check_found(server: &str, homeserver: &Url) -> Result<()> {
    check(homeserver.as_str())?;
    let named = || {
        destinations(server)
            .iter()
            .any(|url| url.scheme() == "http")
    };
    if secure(homeserver) || named() {
        Ok(())
    } else {
        Err(BackendError::new(ErrorCode::Insecure, FOUND_NOT_SECURE))
    }
}

/// Refuses `homeserver`, which another device's QR code named, where it is
/// not [`secure`].
pub(crate) fn check_named_by_code(homeserver: &str) -> Result<()> {
    check_where(true, homeserver)
}

/// Whether this device can never reach `homeserver` ([`check`]), so a
/// session stored for it can never be ended from here. Tests take the
/// Android app's rule, which is the one that refuses anything.
pub(crate) fn never_reached(homeserver: &str) -> bool {
    check_where(HTTPS_ONLY || cfg!(test), homeserver).is_err()
}

fn check_where(https_only: bool, homeserver: &str) -> Result<()> {
    if !https_only || destinations(homeserver).iter().all(may_send) {
        Ok(())
    } else {
        Err(not_secure())
    }
}

/// Every address the SDK may send its first request to for `homeserver`,
/// read as the SDK reads it: as a server name (its scheme stripped, and
/// asked over http only after a literal `http://`), and as a URL, which the
/// URL parser accepts in more forms than `scheme://` (`http:host`,
/// `HTTP:/host`, a tab inside the scheme's slashes). Whichever of the two the
/// SDK's discovery or a stored homeserver URL takes, it is among these.
fn destinations(homeserver: &str) -> Vec<Url> {
    let mut destinations = Vec::new();
    if let Ok(name) = matrix_sdk::sanitize_server_name(homeserver) {
        let scheme = if homeserver.trim_start().starts_with("http://") {
            "http"
        } else {
            "https"
        };
        destinations.extend(Url::parse(&format!("{scheme}://{name}")));
    }
    destinations.extend(Url::parse(homeserver.trim()));
    destinations
}

/// Whether the HTTP client may send a request to `url`: it sends only http
/// and https, and http only to this device.
fn may_send(url: &Url) -> bool {
    url.scheme() != "http" || secure(url)
}

/// Whether `error` comes down to an error of type `T` (one the redirect
/// policy gave).
fn comes_down_to<T: std::error::Error + 'static>(
    error: &(dyn std::error::Error + 'static),
) -> bool {
    let mut next = Some(error);
    while let Some(error) = next {
        if error.is::<T>() {
            return true;
        }
        next = error.source();
    }
    false
}

/// Whether `error` comes down to a redirect that was refused as not secure.
pub(crate) fn refused_redirect(error: &(dyn std::error::Error + 'static)) -> bool {
    comes_down_to::<InsecureRedirect>(error)
}

/// Whether `error` comes down to a redirect answered to a request carrying
/// credentials.
pub(crate) fn redirected_credentials(error: &(dyn std::error::Error + 'static)) -> bool {
    comes_down_to::<CredentialRedirect>(error)
}

/// Redirects as reqwest does by default (at most ten); for requests that
/// carry a body (`bodies`), a 307 or 308, which sends the body again, only
/// to the same origin; and where cleartext is refused (`https_only`), never
/// to an address that is not [`secure`], nor from https down to http.
fn redirects(https_only: bool, bodies: bool) -> reqwest::redirect::Policy {
    redirects_where(https_only, https_only, bodies)
}

/// [`redirects`], never from https down to http where `stays_secure`.
fn redirects_where(
    https_only: bool,
    stays_secure: bool,
    bodies: bool,
) -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(move |attempt| {
        let from = attempt.previous().last();
        let resends = matches!(attempt.status().as_u16(), 307 | 308);
        if bodies && resends && from.is_some_and(|from| from.origin() != attempt.url().origin()) {
            return attempt.error(CredentialRedirect);
        }
        let downgrade =
            attempt.url().scheme() == "http" && from.is_some_and(|from| from.scheme() == "https");
        if attempt.previous().len() > 10 {
            attempt.error("too many redirects")
        } else if (stays_secure && downgrade) || (https_only && !secure(attempt.url())) {
            attempt.error(InsecureRedirect)
        } else {
            attempt.follow()
        }
    })
}

/// The HTTP clients of a [`matrix_sdk::Client`]: [`client`], with `proxy`
/// if there is one, and its twin for the requests that carry a body.
pub(crate) fn configure(builder: ClientBuilder, proxy: Option<String>) -> Result<ClientBuilder> {
    configure_where(HTTPS_ONLY, builder, proxy)
}

pub(crate) fn configure_where(
    https_only: bool,
    builder: ClientBuilder,
    proxy: Option<String>,
) -> Result<ClientBuilder> {
    configure_with(https_only, builder, proxy, Connected::default())
}

/// The HTTP clients of an account's next renewal, with a connection to the
/// homeserver each, where one was found before the SDK's own clients had it
/// (`account::back`).
#[derive(Clone, Default)]
pub(crate) struct Connected(std::sync::Arc<std::sync::Mutex<Option<Clients>>>);

/// The HTTP client of an account, the one for the requests that carry a body,
/// and the one for uploads of files ([`upload_client`]).
pub(crate) type Clients = (reqwest::Client, reqwest::Client, reqwest::Client);

impl Connected {
    pub(crate) fn keep(&self, clients: Clients) {
        *self.0.lock().unwrap() = Some(clients);
    }

    fn take(&self) -> Option<Clients> {
        self.0.lock().unwrap().take()
    }
}

/// [`configure`], with `connected` for the clients of the next renewal.
pub(crate) fn configure_with(
    https_only: bool,
    builder: ClientBuilder,
    proxy: Option<String>,
    connected: Connected,
) -> Result<ClientBuilder> {
    let builder = builder
        .http_client(client_where(https_only, proxy.clone(), false)?)
        .http_client_for_bodies(client_where(https_only, proxy.clone(), true)?)
        .http_client_for_uploads(upload_client(https_only, proxy.clone())?);
    // The same three again, with no connection open yet ([`fresh_for_push`],
    // [`matrix_sdk::Client::renew_sync`]).
    let builder = builder.renew_http_clients_with(move || {
        connected
            .take()
            .or_else(|| clients_where(https_only, proxy.clone()))
    });
    Ok(builder)
}

/// The HTTP clients of an account, with no connection open yet.
pub(crate) fn clients_where(https_only: bool, proxy: Option<String>) -> Option<Clients> {
    Some((
        client_where(https_only, proxy.clone(), false).ok()?,
        client_where(https_only, proxy.clone(), true).ok()?,
        upload_client(https_only, proxy).ok()?,
    ))
}

/// Clients to the homeserver at `base`, once both that requests go over all
/// the time reached it; `None` when they did not within `wait`, or something
/// else answered (a network that wants a sign-in first).
pub(crate) async fn connect(
    base: &str,
    proxy: Option<String>,
    wait: std::time::Duration,
) -> Option<Clients> {
    let url = versions_url(HTTPS_ONLY, base).ok()??;
    let clients = clients_where(HTTPS_ONLY, proxy)?;
    let asked = async |client: &reqwest::Client| {
        let answer = client.get(url.clone()).timeout(wait).send().await.ok()?;
        let body = answer.bytes().await.ok()?;
        let body: serde_json::Value = crate::util::from_json_slice(&body).ok()?;
        body.get("versions").map(|_| ())
    };
    let (first, second) = futures_util::join!(asked(&clients.0), asked(&clients.1));
    first.and(second).map(|()| clients)
}

/// A client for discovering the homeserver of `server` (what the user
/// typed), refused before anything is sent where the SDK could reach it in
/// cleartext ([`check`]). What it asks over https is answered over https on
/// every host: whoever could change the answer on the way could name a
/// homeserver of their own.
pub(crate) fn discovery(server: &str, proxy: Option<String>) -> Result<ClientBuilder> {
    discovery_where(HTTPS_ONLY, server, proxy)
}

fn discovery_where(https_only: bool, server: &str, proxy: Option<String>) -> Result<ClientBuilder> {
    check_where(https_only, server)?;
    let client = |bodies| {
        let redirects = redirects_where(https_only, true, bodies);
        build_client(https_only, proxy.clone(), redirects, bodies)
    };
    Ok(matrix_sdk::Client::builder()
        .server_name_or_homeserver_url(server)
        .http_client(client(false)?)
        .http_client_for_bodies(client(true)?))
}

/// An HTTP client as the SDK builds its own (`HttpSettings::make_client`:
/// the same agent, TLS floor, keep-alive and timeout), with `proxy` if there
/// is one, following the [`redirects`] allowed. For requests of the
/// backend's own, such as asking why a homeserver cannot be reached, it is
/// what the SDK's client would meet.
///
/// Where cleartext is refused, the http
/// it allows reaches this device and nothing else: `localhost` is this
/// device's loopback address whatever a name server says, and http goes to
/// it directly, never through a proxy (neither one from the environment nor
/// the one given, which carries https only).
pub(crate) fn client(proxy: Option<String>) -> Result<reqwest::Client> {
    client_where(HTTPS_ONLY, proxy, false)
}

/// [`client`], following the [`redirects`] for requests that carry a body
/// when `bodies` is set.
pub(crate) fn client_where(
    https_only: bool,
    proxy: Option<String>,
    bodies: bool,
) -> Result<reqwest::Client> {
    build_client(https_only, proxy, redirects(https_only, bodies), bodies)
}

/// The client for uploads of files: [`client_where`] for requests that carry a
/// body, with connections of its own. A large file over a slow link fills the
/// connection it goes over for minutes: the messages and syncs would wait
/// behind it there, and the answer to a ping comes too late to say anything of
/// the connection. So it has longer to come, and none is asked for once the
/// file is there.
fn upload_client(https_only: bool, proxy: Option<String>) -> Result<reqwest::Client> {
    built(upload_builder(https_only, proxy)?)
}

fn upload_builder(https_only: bool, proxy: Option<String>) -> Result<reqwest::ClientBuilder> {
    let client = client_builder(https_only, proxy, redirects(https_only, true), true)?
        .http2_keep_alive_timeout(UPLOAD_STILL - PING_INTERVAL)
        .http2_keep_alive_while_idle(false)
        .pool_idle_timeout(UPLOADS_IDLE);
    // How long what was sent may stay unacknowledged: 30 s otherwise. The
    // other systems have a patience of their own.
    #[cfg(any(target_os = "linux", target_os = "android"))]
    let client = client.tcp_user_timeout(UPLOAD_STILL);
    Ok(client)
}

/// Notification artwork is fetched only from the signed-in homeserver.
#[cfg(not(target_family = "wasm"))]
pub(crate) fn notification_media_client(proxy: Option<String>) -> Result<reqwest::Client> {
    build_client(HTTPS_ONLY, proxy, reqwest::redirect::Policy::none(), false)
}

/// How long an HTTP/2 connection may leave a ping unanswered before it is
/// taken for dead, and every request on it fails. A ping goes out only
/// after 10 s in which nothing came on the connection, so a connection that
/// went dead (the device slept, or changed networks) is found within half a
/// minute, while a slow link or a homeserver busy sending something else
/// does not lose every request on the connection to an answer a few seconds
/// late. (The web view's own network stack, which the apps used before,
/// gave up on a connection only after 10 s in which nothing at all came.)
#[cfg(not(test))]
const PING_INTERVAL: std::time::Duration = std::time::Duration::from_secs(10);
#[cfg(test)]
const PING_INTERVAL: std::time::Duration = std::time::Duration::from_millis(150);

#[cfg(not(test))]
const PING_ANSWER_WAIT: std::time::Duration = std::time::Duration::from_secs(20);
#[cfg(test)]
const PING_ANSWER_WAIT: std::time::Duration = std::time::Duration::from_millis(350);

/// The same for an HTTP/1.1 connection, which has no pings: the system asks
/// the other end for a sign after this long without one, this many times, so
/// that a dead one is found within half a minute as well. Neither this nor a
/// ping is a request the homeserver counts.
const TCP_PROBE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(7);
const TCP_PROBES: u32 = 3;

/// How long nothing of an upload may get through before its connection is taken
/// for dead. Longer than for the rest: the network of a plane or a train is
/// often gone for a minute, and the file would start from its beginning. A
/// little shorter than the SDK's own limit (`http_client::movement`), so that
/// the file does not go over the same connection again.
#[cfg(not(test))]
const UPLOAD_STILL: std::time::Duration = std::time::Duration::from_secs(100);
#[cfg(test)]
const UPLOAD_STILL: std::time::Duration = std::time::Duration::from_millis(1500);

/// How long a connection for uploads is kept for the next one.
const UPLOADS_IDLE: std::time::Duration = std::time::Duration::from_secs(30);

/// How long a connection may take to be made. One that takes longer never
/// is, as with the internet gone behind a router that still answers: such a
/// request fails for want of a connection, not of an answer.
const CONNECT_WAIT: std::time::Duration = std::time::Duration::from_secs(15);

/// How long the homeserver may have been silent before a push is fetched
/// over new connections. A push mostly wakes a device that slept, and what
/// its connections went through is found out only by [`PING_ANSWER_WAIT`]:
/// the push would wait that long on one that died. Pushes close together
/// share theirs; otherwise it costs a handshake.
const SILENT_BEFORE_PUSH: std::time::Duration = std::time::Duration::from_secs(5);

/// How long nothing may come from the homeserver while a push is handled
/// before its requests are sent again over new connections.
#[cfg(not(test))]
const SILENT_IN_PUSH: std::time::Duration = std::time::Duration::from_secs(3);
#[cfg(test)]
const SILENT_IN_PUSH: std::time::Duration = std::time::Duration::from_millis(350);

#[cfg(not(test))]
const WATCH_PUSH_POLL: std::time::Duration = std::time::Duration::from_millis(250);
#[cfg(test)]
const WATCH_PUSH_POLL: std::time::Duration = std::time::Duration::from_millis(20);

/// Before a push is fetched: its requests do not go over connections that may
/// have died while nothing was heard ([`SILENT_BEFORE_PUSH`]).
pub(crate) fn fresh_for_push(client: &matrix_sdk::Client) {
    if client.http_client().renew_if_silent(SILENT_BEFORE_PUSH) {
        tracing::debug!("a push is fetched over new connections");
    }
}

/// While a push is handled: the connections may have died a moment before it
/// came (the device changed networks in the middle of a conversation), where
/// [`fresh_for_push`] still took them for good. Once nothing came for
/// [`SILENT_IN_PUSH`], what waits is sent again over new ones; once for a
/// push, as a slow homeserver is no faster for being asked again. Never ends:
/// dropped with the push.
pub(crate) async fn watch_push(client: &matrix_sdk::Client) -> std::convert::Infallible {
    while !client.http_client().renew_if_silent(SILENT_IN_PUSH) {
        tokio::time::sleep(WATCH_PUSH_POLL).await;
    }
    tracing::debug!("a push goes on over new connections");
    std::future::pending().await
}

fn build_client(
    https_only: bool,
    proxy: Option<String>,
    redirect: reqwest::redirect::Policy,
    bodies: bool,
) -> Result<reqwest::Client> {
    built(client_builder(https_only, proxy, redirect, bodies)?)
}

fn built(client: reqwest::ClientBuilder) -> Result<reqwest::Client> {
    client
        .build()
        .map_err(|error| BackendError::internal(format!("the HTTP client: {error}")))
}

/// [`build_client`], before it is built.
fn client_builder(
    https_only: bool,
    proxy: Option<String>,
    redirect: reqwest::redirect::Policy,
    bodies: bool,
) -> Result<reqwest::ClientBuilder> {
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
    let mut client = reqwest::Client::builder()
        .user_agent("matrix-rust-sdk")
        .min_tls_version(reqwest::tls::Version::TLS_1_2)
        .http2_keep_alive_interval(PING_INTERVAL)
        .http2_keep_alive_timeout(PING_ANSWER_WAIT)
        .http2_keep_alive_while_idle(true)
        .tcp_keepalive(TCP_PROBE_INTERVAL)
        .tcp_keepalive_interval(TCP_PROBE_INTERVAL)
        .tcp_keepalive_retries(TCP_PROBES)
        .connect_timeout(CONNECT_WAIT)
        .timeout(std::time::Duration::from_secs(30))
        .redirect(redirect);
    if bodies {
        // A request with a body goes again only when the SDK decides so,
        // never by reqwest's own retry of a refused HTTP/2 stream: a message
        // in plaintext must not go again once its room is known encrypted.
        client = client.retry(reqwest::retry::never());
    }
    // A request without a body keeps reqwest's own: one the homeserver
    // refused before it did anything with it (an HTTP/2 stream refused, or
    // a connection it is closing gracefully) goes again on another
    // connection. No body goes over this client: the SDK sends them over
    // the other one (`configure`), and so does the backend.

    if https_only {
        client = client.no_proxy().resolve_to_addrs(
            "localhost",
            // Port 0: the URL's port is used.
            &[
                SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
                SocketAddr::from((Ipv6Addr::LOCALHOST, 0)),
            ],
        );
    }
    if let Some(proxy) = proxy {
        let all = reqwest::Proxy::all(proxy.as_str())
            .map_err(|error| BackendError::internal(format!("the proxy: {error}")))?;
        client = client.proxy(if https_only {
            reqwest::Proxy::custom(move |url| (url.scheme() != "http").then(|| proxy.clone()))
        } else {
            all
        });
    }
    Ok(client)
}

/// What the user sees for a linked picture that is not fetched: one not on
/// a public website.
pub(crate) const NOT_PUBLIC: &str = "Dirac saves a linked picture only from a public website.";

/// A linked picture's address, or an address it redirects to, that
/// [`linked_destination`] refuses, or a name that resolves to an address
/// that is not [`public`].
#[derive(Debug)]
pub(crate) struct LinkedRefused;

impl std::fmt::Display for LinkedRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(NOT_PUBLIC)
    }
}

impl std::error::Error for LinkedRefused {}

/// Whether `error` comes down to a linked picture's destination refused.
pub(crate) fn refused_linked(error: &(dyn std::error::Error + 'static)) -> bool {
    comes_down_to::<LinkedRefused>(error)
}

/// Whether `ip` is an address on the public internet: not this device, not
/// a private, shared, link-local, multicast, documentation or reserved
/// network, and, for an IPv6 address that carries an IPv4 one (mapped,
/// NAT64, 6to4), not one whose IPv4 address is any of those.
pub fn public(ip: std::net::IpAddr) -> bool {
    use std::net::{IpAddr, Ipv4Addr};
    fn public_v4(ip: Ipv4Addr) -> bool {
        let [a, b, c, _] = ip.octets();
        !(ip.is_private()
            || ip.is_loopback()
            || ip.is_link_local()
            || ip.is_unspecified()
            || ip.is_broadcast()
            || ip.is_documentation()
            || ip.is_multicast()
            || a == 0
            // Shared address space (carrier-grade NAT).
            || (a == 100 && (b & 0xc0) == 64)
            // IETF protocol assignments.
            || (a == 192 && b == 0 && c == 0)
            // Benchmarking.
            || (a == 198 && (b & 0xfe) == 18)
            // Reserved.
            || a >= 240)
    }
    match ip {
        IpAddr::V4(ip) => public_v4(ip),
        IpAddr::V6(ip) => {
            if let Some(v4) = ip.to_ipv4_mapped() {
                return public_v4(v4);
            }
            let s = ip.segments();
            let embedded = |high: u16, low: u16| {
                public_v4(Ipv4Addr::new(
                    (high >> 8) as u8,
                    high as u8,
                    (low >> 8) as u8,
                    low as u8,
                ))
            };
            match s {
                // NAT64, as DNS64 networks answer for IPv4-only names.
                [0x64, 0xff9b, 0, 0, 0, 0, high, low] => embedded(high, low),
                // 6to4.
                [0x2002, high, low, ..] => embedded(high, low),
                // Only global unicast (2000::/3) is on the public internet:
                // this leaves out the unspecified and loopback addresses,
                // IPv4-compatible and IPv4-translated ones, discard-only
                // (100::/64), local-use NAT64 (64:ff9b:1::/48), unique local,
                // link-local, site-local and multicast.
                _ if (s[0] & 0xe000) != 0x2000 => false,
                // IETF protocol assignments (2001::/23: Teredo,
                // benchmarking, ORCHID and the like) and documentation
                // (2001:db8::/32, 3fff::/20).
                _ => {
                    !((s[0] == 0x2001 && s[1] < 0x0200)
                        || (s[0] == 0x2001 && s[1] == 0x0db8)
                        || (s[0] & 0xfff0) == 0x3ff0)
                }
            }
        }
    }
}

/// Who asked for a linked picture (one a message links to, outside Matrix),
/// which decides where it may be fetched from ([`linked_destination`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinkedAsk {
    /// The app, or a page, on its own: over https, from public addresses
    /// only, redirects included.
    ByTheApp,
    /// The user's own Save, once they picked where the file goes in the
    /// system's Save dialog, which no page can answer for them (the host's
    /// save path holds that line). The address is the user's choice: http
    /// or https, on the public internet or their own network or device,
    /// redirects followed as v1.9.3 followed them (anywhere), as v1.9.3
    /// saved a linked picture on the desktop and on Android.
    ByTheUsersSave,
}

/// Whether a linked picture may be fetched from `url`, or followed to it on
/// a redirect, when `asked` so. Never with a user name or password in the
/// address, nor over anything but http(s). [`LinkedAsk::ByTheApp`] also
/// needs https and a host that is not this device by name or a
/// non-[`public`] address by number, a name being checked again on the
/// addresses it resolves to ([`PublicOnly`], or [`resolves_public`] through
/// a proxy). Whoever asked, the request is a bodyless GET with no token,
/// cookie or `Referer`, https verifies the certificate as usual, and the
/// download is held to its size cap and checked to be a picture.
pub(crate) fn linked_destination(
    url: &Url,
    asked: LinkedAsk,
) -> std::result::Result<(), LinkedRefused> {
    let web = matches!(url.scheme(), "http" | "https") && url.host().is_some();
    let no_credentials = url.username().is_empty() && url.password().is_none();
    let ok = web
        && no_credentials
        && match asked {
            LinkedAsk::ByTheUsersSave => true,
            LinkedAsk::ByTheApp => {
                let host_ok = match url.host() {
                    Some(url::Host::Domain(name)) => {
                        let name = name.trim_end_matches('.').to_ascii_lowercase();
                        name != "localhost" && !name.ends_with(".localhost")
                    }
                    Some(url::Host::Ipv4(ip)) => public(ip.into()),
                    Some(url::Host::Ipv6(ip)) => public(ip.into()),
                    None => false,
                };
                url.scheme() == "https" && host_ok
            }
        };
    if ok { Ok(()) } else { Err(LinkedRefused) }
}

/// Resolves a name as the system does, and refuses it when any address it
/// resolves to is not [`public`]: one bad address is enough, so that a name
/// cannot mix a public address with one on the user's network.
struct PublicOnly;

impl reqwest::dns::Resolve for PublicOnly {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_owned();
        Box::pin(async move {
            let addrs: Vec<std::net::SocketAddr> =
                tokio::net::lookup_host((host.as_str(), 0)).await?.collect();
            if addrs.is_empty() || addrs.iter().any(|addr| !public(addr.ip())) {
                return Err(Box::new(LinkedRefused) as Box<dyn std::error::Error + Send + Sync>);
            }
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// Resolves `host` here and refuses it unless every address it resolves to
/// is [`public`]: for a fetch through a proxy, which resolves names itself,
/// so that no name the page chose leads it to the user's network as far as
/// this device can tell. An address in the URL itself is checked by
/// [`linked_destination`].
pub(crate) async fn resolves_public(url: &Url) -> std::result::Result<(), LinkedRefused> {
    let Some(url::Host::Domain(host)) = url.host() else {
        return Ok(());
    };
    let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host, 0))
        .await
        .map_err(|_| LinkedRefused)?
        .collect();
    if addrs.is_empty() || addrs.iter().any(|addr| !public(addr.ip())) {
        return Err(LinkedRefused);
    }
    Ok(())
}

/// The client that fetches a picture a message links to (outside Matrix,
/// so under a policy of its own, not the homeserver's): it follows no
/// redirect itself ([`linked_get`] does, checking each one), no `Referer`
/// is sent, and for [`LinkedAsk::ByTheApp`] names are resolved by
/// [`PublicOnly`] where it connects to the website itself. With `proxy`,
/// the proxy connects, and [`linked_get`] checks each name here first.
pub(crate) fn linked_client(proxy: Option<String>, asked: LinkedAsk) -> Result<reqwest::Client> {
    linked_client_where(proxy, asked == LinkedAsk::ByTheApp)
}

pub(crate) fn linked_client_where(
    proxy: Option<String>,
    public_only: bool,
) -> Result<reqwest::Client> {
    built(linked_builder(proxy, public_only)?)
}

/// The same client for a request with a body: nothing goes out a second time
/// by reqwest's own retry, as in [`client_builder`].
#[cfg(feature = "own-calls")]
pub(crate) fn linked_poster(proxy: Option<String>, public_only: bool) -> Result<reqwest::Client> {
    built(linked_builder(proxy, public_only)?.retry(reqwest::retry::never()))
}

fn linked_builder(proxy: Option<String>, public_only: bool) -> Result<reqwest::ClientBuilder> {
    let client = reqwest::Client::builder()
        .user_agent("Dirac")
        .min_tls_version(reqwest::tls::Version::TLS_1_2)
        .referer(false)
        .redirect(reqwest::redirect::Policy::none());
    Ok(match proxy {
        Some(proxy) => client.proxy(
            reqwest::Proxy::all(proxy.as_str())
                .map_err(|error| BackendError::internal(format!("the proxy: {error}")))?,
        ),
        None => {
            let client = client.no_proxy();
            if public_only {
                client.dns_resolver(PublicOnly)
            } else {
                client
            }
        }
    })
}

/// Why [`linked_get`] fetched nothing.
#[derive(Debug)]
pub(crate) enum LinkedFailure {
    /// An address on the way is not one a linked picture is fetched from.
    Refused,
    TooManyRedirects,
    Http(reqwest::Error),
}

/// GETs the linked picture at `url` over `client` (a [`linked_client`] for
/// the same `asked`), following at most ten redirects itself, as v1.9.3's
/// client did: the first address and every one a redirect names must pass
/// [`linked_destination`], and, for [`LinkedAsk::ByTheApp`] through a proxy
/// (`proxied`), resolve here to public addresses only. Without a proxy,
/// [`PublicOnly`] checks the very addresses connected to.
pub(crate) async fn linked_get(
    client: &reqwest::Client,
    url: Url,
    asked: LinkedAsk,
    proxied: bool,
) -> std::result::Result<reqwest::Response, LinkedFailure> {
    linked_get_where(
        client,
        url,
        |url| linked_destination(url, asked),
        proxied && asked == LinkedAsk::ByTheApp,
    )
    .await
}

async fn linked_get_where(
    client: &reqwest::Client,
    url: Url,
    allowed: impl Fn(&Url) -> std::result::Result<(), LinkedRefused>,
    check_names: bool,
) -> std::result::Result<reqwest::Response, LinkedFailure> {
    linked_get_with(client, url, allowed, check_names, None).await
}

/// [`linked_get_where`], asking for the part `range` (a `Range` header's
/// value) of the file where there is one, at every address on the way.
pub(crate) async fn linked_get_with(
    client: &reqwest::Client,
    mut url: Url,
    allowed: impl Fn(&Url) -> std::result::Result<(), LinkedRefused>,
    check_names: bool,
    range: Option<&str>,
) -> std::result::Result<reqwest::Response, LinkedFailure> {
    for _ in 0..=10 {
        allowed(&url).map_err(|_| LinkedFailure::Refused)?;
        if check_names {
            resolves_public(&url)
                .await
                .map_err(|_| LinkedFailure::Refused)?;
        }
        let mut request = client.get(url.clone());
        if let Some(range) = range {
            request = request.header(reqwest::header::RANGE, range);
        }
        let mut request = request.build().map_err(LinkedFailure::Http)?;
        *request.timeout_mut() = Some(std::time::Duration::MAX);
        let response = client.execute(request).await.map_err(|error| {
            if refused_linked(&error) {
                LinkedFailure::Refused
            } else {
                LinkedFailure::Http(error)
            }
        })?;
        if !response.status().is_redirection() {
            return Ok(response);
        }
        let Some(next) = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|location| location.to_str().ok())
            .and_then(|location| url.join(location).ok())
        else {
            return Ok(response);
        };
        url = next;
    }
    Err(LinkedFailure::TooManyRedirects)
}

/// Why the homeserver at `base` (a base URL) cannot be reached, when it is
/// a reason the user can act on: its certificate was refused, or it would
/// be reached in cleartext. Asks it for its versions over `client`.
pub(crate) async fn why_unreachable(client: &reqwest::Client, base: &str) -> Option<BackendError> {
    let url = match versions_url(HTTPS_ONLY, base) {
        Ok(Some(url)) => url,
        Ok(None) => return None,
        Err(refused) => return Some(refused),
    };
    let error = client.get(url).send().await.err()?;
    if let Some(why) = crate::error::certificate_problem(&error) {
        return Some(BackendError::new(ErrorCode::Certificate, why));
    }
    refused_redirect(&error).then(not_secure)
}

/// The address of the versions endpoint of the homeserver at `base`, built
/// from `base` parsed as a URL (never by appending text, which can turn a
/// path into a host), and refused where cleartext is refused (`https_only`)
/// and it is not [`secure`]. None when `base` is not a URL with a host.
fn versions_url(https_only: bool, base: &str) -> Result<Option<Url>> {
    check_where(https_only, base)?;
    let Ok(mut url) = Url::parse(base.trim()) else {
        return Ok(None);
    };
    if url.cannot_be_a_base() || url.host().is_none() {
        return Ok(None);
    }
    if !url.path().ends_with('/') {
        let path = format!("{}/", url.path());
        url.set_path(&path);
    }
    let Ok(url) = url.join("_matrix/client/versions") else {
        return Ok(None);
    };
    if https_only && !may_send(&url) {
        return Err(not_secure());
    }
    Ok(Some(url))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_versions_probe_goes_to_the_parsed_homeserver_and_nowhere_else() {
        let at = |base: &str| versions_url(true, base).unwrap().map(String::from);
        assert_eq!(
            at("https://matrix.example.org").as_deref(),
            Some("https://matrix.example.org/_matrix/client/versions")
        );
        assert_eq!(
            at("https://example.org/matrix/").as_deref(),
            Some("https://example.org/matrix/_matrix/client/versions")
        );
        assert_eq!(
            at("http://localhost:8008").as_deref(),
            Some("http://localhost:8008/_matrix/client/versions")
        );
        // No host: nothing is asked (appending the endpoint as text would
        // have made `_matrix` the host of a cleartext request).
        for hostless in ["http://", "http:", "https://", "http:///", "mailto:a@b"] {
            assert_eq!(at(hostless), None, "{hostless}");
        }
        assert_eq!(
            versions_url(true, "http://matrix.example.org")
                .unwrap_err()
                .code,
            ErrorCode::Insecure
        );
        // The desktop app asks what its user named.
        assert!(
            versions_url(false, "http://matrix.example.org")
                .unwrap()
                .is_some()
        );
    }

    fn url(text: &str) -> Url {
        Url::parse(text).unwrap()
    }

    #[test]
    fn https_and_this_device_are_secure_and_nothing_else_is() {
        for good in [
            "https://matrix.example.org",
            "https://192.168.77.5:8448",
            "http://localhost:8008",
            "http://LOCALHOST:8008",
            "http://127.0.0.1:18008",
            "http://127.0.0.2",
            "http://[::1]:8008",
        ] {
            assert!(secure(&url(good)), "{good}");
        }
        for bad in [
            "http://matrix.example.org",
            "http://192.168.77.5:8008",
            "http://10.0.2.2:18008",
            "http://localhost.example.org",
            "http://[fe80::1]:8008",
            "ftp://localhost",
        ] {
            assert!(!secure(&url(bad)), "{bad}");
        }
    }

    #[test]
    fn a_cleartext_homeserver_is_refused_where_https_is_required() {
        let refused = check_where(true, "http://matrix.example.org").unwrap_err();
        assert_eq!(refused.code, ErrorCode::Insecure);
        assert_eq!(refused.message, NOT_SECURE);
        check_where(true, " http://localhost:18008 ").unwrap();
        check_where(true, "https://matrix.example.org").unwrap();
        // A server name is reached over https.
        check_where(true, "example.org").unwrap();
        check_where(true, "example.org:8448").unwrap();
        check_where(true, "localhost:8008").unwrap();
        check_where(true, "matrix.example.org/path").unwrap();
        // Forms without a literal `http://` that the SDK still reads as an
        // http URL are refused too, as is one the user typed in capitals.
        for form in [
            "http:matrix.example.org",
            "http:/matrix.example.org",
            "http:\\\\matrix.example.org",
            "http:\t//matrix.example.org",
            "HTTP://matrix.example.org",
            "hTtP:matrix.example.org:8008/path",
            "http:80",
        ] {
            let refused = check_where(true, form).expect_err(form);
            assert_eq!(refused.code, ErrorCode::Insecure, "{form}");
        }
        check_where(true, "http:localhost:8008").unwrap();
        // The desktop app allows what its user names.
        check_where(false, "http://matrix.example.org").unwrap();
    }

    #[test]
    fn a_refused_redirect_is_found_in_the_error_that_carries_it() {
        #[derive(Debug)]
        struct Outer(InsecureRedirect);
        impl std::fmt::Display for Outer {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("redirect failed")
            }
        }
        impl std::error::Error for Outer {
            fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
                Some(&self.0)
            }
        }
        assert!(refused_redirect(&Outer(InsecureRedirect)));
        assert!(!refused_redirect(&std::io::Error::other("refused")));
    }

    /// A homeserver at `localhost` that presents a self-signed certificate,
    /// made for the test, and the port it listens on.
    async fn untrusted_homeserver() -> u16 {
        tls_homeserver(None).await
    }

    /// A homeserver at `localhost` with a self-signed certificate made for
    /// the test, which gives `answer` to every request (or completes the
    /// handshake, where it is refused, and nothing else), and its port.
    async fn tls_homeserver(answer: Option<Vec<u8>>) -> u16 {
        use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
        use std::sync::Arc;
        let made = rcgen::generate_simple_self_signed(vec!["localhost".to_owned()]).unwrap();
        let certificate = CertificateDer::from(made.cert.der().to_vec());
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(made.key_pair.serialize_der()));
        let config = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![certificate], key)
        .unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let acceptor = acceptor.clone();
                let answer = answer.clone();
                tokio::spawn(async move {
                    use tokio::io::{AsyncReadExt, AsyncWriteExt};
                    let Ok(mut stream) = acceptor.accept(socket).await else {
                        return;
                    };
                    if let Some(answer) = answer {
                        let mut request = [0u8; 1024];
                        let _ = stream.read(&mut request).await;
                        let _ = stream.write_all(&answer).await;
                        let _ = stream.shutdown().await;
                    }
                });
            }
        });
        port
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_refused_certificate_is_why_a_homeserver_cannot_be_reached() {
        let port = untrusted_homeserver().await;
        let why = why_unreachable(
            &client(None).unwrap(),
            &format!("https://localhost:{port}/"),
        )
        .await
        .expect("a reason");
        assert_eq!(why.code, ErrorCode::Certificate);
        assert_eq!(
            why.message,
            "this device does not trust the homeserver's certificate"
        );
        // Nothing to say about a homeserver that is simply not there.
        let gone = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = gone.local_addr().unwrap();
        drop(gone);
        assert_eq!(
            why_unreachable(&client(None).unwrap(), &format!("http://{address}")).await,
            None
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_redirect_to_cleartext_is_not_followed() {
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = [0u8; 1024];
                let _ = socket.read(&mut request).await;
                let _ = socket
                    .write_all(b"HTTP/1.1 302 Found\r\nLocation: http://matrix.example.org/_matrix/client/versions\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
            }
        });
        let client = reqwest::Client::builder()
            .redirect(redirects(true, false))
            .build()
            .unwrap();
        let error = client
            .get(format!("http://{address}/_matrix/client/versions"))
            .send()
            .await
            .unwrap_err();
        assert!(error.is_redirect());
        assert!(refused_redirect(&error));
    }

    /// An address of this machine off its loopback interface, where one can
    /// be had (connecting a UDP socket sends nothing).
    fn off_loopback() -> Option<std::net::IpAddr> {
        let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
        socket.connect("192.0.2.1:9").ok()?;
        let ip = socket.local_addr().ok()?.ip();
        (!ip.is_loopback() && !ip.is_unspecified()).then_some(ip)
    }

    /// A listener on `ip` that counts the connections made to it and those
    /// that opened with anything but a TLS handshake (cleartext).
    async fn watched(
        ip: std::net::IpAddr,
    ) -> (
        std::net::SocketAddr,
        std::sync::Arc<std::sync::atomic::AtomicUsize>,
        std::sync::Arc<std::sync::atomic::AtomicUsize>,
    ) {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        use tokio::io::AsyncReadExt;
        let listener = tokio::net::TcpListener::bind((ip, 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let (connections, cleartext) =
            (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let (seen, plain) = (connections.clone(), cleartext.clone());
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                seen.fetch_add(1, Ordering::SeqCst);
                let mut first = [0u8; 1];
                // 0x16 opens a TLS handshake record.
                if socket.read(&mut first).await.unwrap_or(0) == 1 && first[0] != 0x16 {
                    plain.fetch_add(1, Ordering::SeqCst);
                }
            }
        });
        (address, connections, cleartext)
    }

    /// Discovers `server` as the login screen does, quickly giving up.
    async fn discover(https_only: bool, server: &str) -> Result<()> {
        let builder = discovery_where(https_only, server, None)?.request_config(
            matrix_sdk::config::RequestConfig::new()
                .disable_retry()
                .timeout(std::time::Duration::from_millis(500)),
        );
        let _ = builder.build().await;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn nothing_is_sent_in_cleartext_off_the_device_whatever_form_the_address_takes() {
        use std::sync::atomic::Ordering;
        let Some(ip) = off_loopback() else {
            eprintln!("SKIPPED: this machine has no address off its loopback interface");
            return;
        };
        let (address, connections, cleartext) = watched(ip).await;
        // Read as http URLs by the SDK: refused before anything is sent.
        let refused = [
            format!("http://{address}"),
            format!("http:{address}"),
            format!("http:/{address}"),
            format!("HTTP://{address}"),
            format!("http:\\\\{address}"),
            format!("http:\t//{address}"),
            format!("http:{address}/_matrix"),
        ];
        for form in &refused {
            let refusal = discover(true, form).await.expect_err(form);
            assert_eq!(refusal.code, ErrorCode::Insecure, "{form}");
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(
            connections.load(Ordering::SeqCst),
            0,
            "a connection was made"
        );
        // A bare host and port, or one with a path: reached over https, or
        // not at all.
        for form in [
            address.to_string(),
            format!("{address}/_matrix"),
            ip.to_string(),
        ] {
            discover(true, &form).await.unwrap();
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(cleartext.load(Ordering::SeqCst), 0, "cleartext was sent");
        // Where cleartext is allowed, the same form does reach the address
        // in cleartext: these forms are what the SDK sends.
        discover(false, &format!("http:{address}")).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(cleartext.load(Ordering::SeqCst) > 0, "the SDK sent nothing");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn allowed_cleartext_goes_straight_to_this_device_and_never_through_a_proxy() {
        use std::sync::atomic::Ordering;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (proxy, proxied, _) = watched(std::net::Ipv4Addr::LOCALHOST.into()).await;
        let homeserver = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = homeserver.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = homeserver.accept().await {
                let mut request = [0u8; 1024];
                let _ = socket.read(&mut request).await;
                let _ = socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                    )
                    .await;
            }
        });
        let client = client_where(true, Some(format!("http://{proxy}")), false).unwrap();
        for host in ["localhost", "LOCALHOST", "127.0.0.1"] {
            let answer = client
                .get(format!("http://{host}:{port}/_matrix/client/versions"))
                .send()
                .await
                .unwrap_or_else(|error| panic!("{host}: {error}"));
            assert_eq!(answer.status(), 200, "{host}");
        }
        assert_eq!(
            proxied.load(Ordering::SeqCst),
            0,
            "http went through the proxy"
        );
        // https still goes through the proxy given.
        let _ = client
            .get("https://matrix.example.org/_matrix/client/versions")
            .timeout(std::time::Duration::from_millis(200))
            .send()
            .await;
        assert_eq!(
            proxied.load(Ordering::SeqCst),
            1,
            "https did not use the proxy"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_redirect_from_https_down_to_http_is_not_followed_even_to_this_device() {
        use std::sync::atomic::Ordering;
        let (plain, reached, _) = watched(std::net::Ipv4Addr::LOCALHOST.into()).await;
        let answer = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://{plain}/_matrix/client/versions\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        let port = tls_homeserver(Some(answer.into_bytes())).await;
        let client = reqwest::Client::builder()
            .redirect(redirects(true, false))
            // The test's own certificate; the redirect is what is tested.
            .tls_danger_accept_invalid_certs(true)
            .build()
            .unwrap();
        let error = client
            .get(format!("https://localhost:{port}/_matrix/client/versions"))
            .send()
            .await
            .unwrap_err();
        assert!(refused_redirect(&error), "{error}");
        assert_eq!(reached.load(Ordering::SeqCst), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_lookup_is_not_followed_from_https_down_to_http_on_any_host() {
        use std::sync::atomic::Ordering;
        let (plain, reached, _) = watched(std::net::Ipv4Addr::LOCALHOST.into()).await;
        let answer = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://{plain}/.well-known/matrix/client\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        let port = tls_homeserver(Some(answer.into_bytes())).await;
        let ask = async |policy| {
            reqwest::Client::builder()
                .redirect(policy)
                // The test's own certificate; the redirect is what is tested.
                .tls_danger_accept_invalid_certs(true)
                .timeout(std::time::Duration::from_millis(500))
                .build()
                .unwrap()
                .get(format!(
                    "https://localhost:{port}/.well-known/matrix/client"
                ))
                .send()
                .await
        };
        let error = ask(redirects_where(false, true, false)).await.unwrap_err();
        assert!(refused_redirect(&error), "{error}");
        assert_eq!(reached.load(Ordering::SeqCst), 0);
        // An account that is signed in is followed as before.
        let _ = ask(redirects(false, false)).await;
        assert_eq!(reached.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_homeserver_without_encryption_is_only_one_the_user_named_so() {
        let at = |url: &str| Url::parse(url).unwrap();
        let plain = at("http://matrix.example.org/");
        for named in [
            "http://example.org",
            " HTTP://example.org",
            "http:example.org",
        ] {
            check_found(named, &plain).expect(named);
        }
        for looked_up in ["example.org", "https://example.org", "example.org:8448"] {
            let refused = check_found(looked_up, &plain).expect_err(looked_up);
            assert_eq!(refused.code, ErrorCode::Insecure, "{looked_up}");
            assert_eq!(refused.message, FOUND_NOT_SECURE);
            check_found(looked_up, &at("https://matrix.example.org/")).expect(looked_up);
            // On this device itself nobody is on the way.
            check_found(looked_up, &at("http://localhost:8008/")).expect(looked_up);
            check_found(looked_up, &at("http://127.0.0.1:8008/")).expect(looked_up);
        }
    }

    /// What a push is fetched over is made anew after a silence, the same as
    /// before in what it allows.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_push_after_a_silence_goes_over_new_connections() {
        let client = configure_where(true, matrix_sdk::Client::builder(), None)
            .unwrap()
            .homeserver_url("https://localhost:1")
            .build()
            .await
            .unwrap();
        let http = client.http_client();
        assert!(!http.renew_if_silent(SILENT_BEFORE_PUSH), "just made");
        let before = (http.raw(), http.raw_for_bodies());
        assert!(http.renew_if_silent(std::time::Duration::ZERO));
        let after = (http.raw(), http.raw_for_bodies());
        assert_eq!(format!("{before:?}"), format!("{after:?}"));
    }

    /// A push whose connection died a moment before it came is fetched over
    /// a new one within seconds, not once a ping went unanswered.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_push_on_a_connection_that_just_died_goes_on_over_a_new_one() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let mut dead = None;
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = [0u8; 2048];
                let _ = socket.read(&mut request).await;
                if dead.is_none() {
                    dead = Some(socket);
                    continue;
                }
                let body = r#"{"versions":["v1.11"]}"#;
                let answer = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(answer.as_bytes()).await;
            }
        });
        let client = configure_where(false, matrix_sdk::Client::builder(), None)
            .unwrap()
            .homeserver_url(format!("http://{address}"))
            .build()
            .await
            .unwrap();
        fresh_for_push(&client);
        let fetch = client
            .send(matrix_sdk::ruma::api::client::discovery::get_supported_versions::Request::new());
        let started = std::time::Instant::now();
        tokio::select! {
            answer = fetch => { answer.unwrap(); }
            never = watch_push(&client) => match never {},
            () = tokio::time::sleep(std::time::Duration::from_secs(10)) => {
                panic!("still waiting on the dead connection")
            }
        }
        assert!(started.elapsed() >= std::time::Duration::from_millis(100));
    }

    /// A homeserver that gives `answer` to every request and keeps each
    /// connection open, its address, and how many were made to it.
    async fn keeps_connections(
        answer: &'static str,
    ) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let made = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = made.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut request = [0u8; 4096];
                    while socket.read(&mut request).await.is_ok_and(|read| read > 0) {
                        let answer = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{answer}",
                            answer.len()
                        );
                        if socket.write_all(answer.as_bytes()).await.is_err() {
                            return;
                        }
                    }
                });
            }
        });
        (address, made)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_clients_that_reached_the_homeserver_first_are_the_accounts_next() {
        use matrix_sdk::ruma::api::client::discovery::get_supported_versions;
        use std::sync::atomic::Ordering::SeqCst;
        let wait = std::time::Duration::from_secs(5);
        let (address, made) = keeps_connections(r#"{"versions":["v1.11"]}"#).await;
        let connected = Connected::default();
        let client = configure_with(
            false,
            matrix_sdk::Client::builder().homeserver_url(&address),
            None,
            connected.clone(),
        )
        .unwrap()
        .build()
        .await
        .unwrap();
        let clients = connect(&address, None, wait).await.expect("it answers");
        assert_eq!(made.load(SeqCst), 2, "a connection for each");
        connected.keep(clients);
        client.renew_sync();
        let asked = get_supported_versions::Request::new();
        client.send(asked).await.unwrap();
        assert_eq!(made.load(SeqCst), 2, "no other connection was made");

        // What answers with a page of its own is not the homeserver.
        let (page, _) = keeps_connections("<!DOCTYPE html><html>Sign in</html>").await;
        assert!(connect(&page, None, wait).await.is_none());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ten_redirects_are_followed_as_by_default_and_an_eleventh_is_not() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = [0u8; 1024];
                let read = socket.read(&mut request).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&request[..read]).into_owned();
                // GET /hop/N: a redirect to /hop/N-1, and /hop/0 answers.
                let left: u32 = request
                    .split_whitespace()
                    .nth(1)
                    .and_then(|path| path.strip_prefix("/hop/"))
                    .and_then(|n| n.parse().ok())
                    .unwrap_or(0);
                let answer = if left == 0 {
                    "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_owned()
                } else {
                    format!(
                        "HTTP/1.1 302 Found\r\nLocation: /hop/{}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        left - 1
                    )
                };
                let _ = socket.write_all(answer.as_bytes()).await;
            }
        });
        let client = reqwest::Client::builder()
            .redirect(redirects(true, false))
            .build()
            .unwrap();
        let ten = client
            .get(format!("http://{address}/hop/10"))
            .send()
            .await
            .unwrap();
        assert_eq!(ten.status(), 200);
        let eleven = client
            .get(format!("http://{address}/hop/11"))
            .send()
            .await
            .unwrap_err();
        assert!(eleven.is_redirect());
        assert!(!refused_redirect(&eleven));
    }

    /// A homeserver at `127.0.0.1` that redirects `/away/...` with `status`
    /// to the same path under `elsewhere`, `/here/...` with `status` to
    /// `/there/...` on itself, and answers anything else with 200, and its
    /// address.
    async fn redirecting(status: u16, elsewhere: std::net::SocketAddr) -> std::net::SocketAddr {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = [0u8; 4096];
                let read = socket.read(&mut request).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&request[..read]).into_owned();
                let path = request.split_whitespace().nth(1).unwrap_or("/").to_owned();
                let location = if let Some(rest) = path.strip_prefix("/away") {
                    Some(format!("http://{elsewhere}{rest}"))
                } else {
                    path.strip_prefix("/here")
                        .map(|rest| format!("/there{rest}"))
                };
                let answer = match location {
                    Some(location) => format!(
                        "HTTP/1.1 {status} Redirect\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    ),
                    None => "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"
                        .to_owned(),
                };
                let _ = socket.write_all(answer.as_bytes()).await;
            }
        });
        address
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_body_is_sent_again_only_to_the_same_origin_whatever_the_endpoint() {
        use std::sync::atomic::Ordering;
        let (elsewhere, reached, _) = watched(std::net::Ipv4Addr::LOCALHOST.into()).await;
        for status in [307, 308] {
            let homeserver = redirecting(status, elsewhere).await;
            for https_only in [true, false] {
                let bodies = client_where(https_only, None, true).unwrap();
                // A homeserver under a path prefix, and the email request of
                // a registration, are covered as much as a login.
                for path in [
                    "/away/_matrix/client/v3/login",
                    "/away/matrix/_matrix/client/v3/login",
                    "/away/_matrix/client/v3/register/email/requestToken",
                    "/away/_matrix/client/v3/account/password",
                ] {
                    let error = bodies
                        .post(format!("http://{homeserver}{path}"))
                        .body(r#"{"password":"hunter2","client_secret":"s"}"#)
                        .send()
                        .await
                        .unwrap_err();
                    assert!(redirected_credentials(&error), "{status} {path}: {error}");
                    assert_eq!(
                        crate::error::from_reqwest(&error).code,
                        ErrorCode::Redirected
                    );
                }
                // To the same origin it is followed.
                let same = bodies
                    .post(format!("http://{homeserver}/here/_matrix/client/v3/login"))
                    .body(r#"{"password":"hunter2"}"#)
                    .send()
                    .await
                    .unwrap();
                assert_eq!(same.status(), 200, "{status}");
                assert!(same.url().path().starts_with("/there/"));
            }
        }
        assert_eq!(reached.load(Ordering::SeqCst), 0, "a body went elsewhere");
        // Requests without a body follow redirects as before: asking how to
        // log in, redirected to another origin, gets there.
        let target = redirecting(302, elsewhere).await;
        let away = redirecting(307, target).await;
        let plain = client_where(false, None, false).unwrap();
        let ways = plain
            .get(format!("http://{away}/away/_matrix/client/v3/login"))
            .send()
            .await
            .unwrap();
        assert_eq!(ways.status(), 200);
        assert_eq!(ways.url().port(), Some(target.port()));
    }

    #[test]
    fn only_public_addresses_are_public() {
        for private in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.77.16",
            "169.254.1.1",
            "100.64.0.1",
            "0.0.0.0",
            "255.255.255.255",
            "224.0.0.1",
            "192.0.2.1",
            "198.18.0.1",
            "240.0.0.1",
            "::1",
            "::",
            "fc00::1",
            "fd12::1",
            "fe80::1",
            "fec0::1",
            "ff02::1",
            "2001:db8::1",
            "::ffff:10.20.30.1",
            "::ffff:127.0.0.1",
            "64:ff9b::a01:203",
            "2002:c0a8:101::1",
            "2001:0:4136:e378::1",
            "::7f00:1",
            // Benchmarking, discard-only, IPv4-translated, local-use NAT64,
            // ORCHID, documentation (3fff::/20).
            "2001:2::1",
            "100::1",
            "::ffff:0:a14:1e01",
            "::ffff:0:101:101",
            "64:ff9b:1::a14:1e01",
            "2001:20::1",
            "3fff::1",
        ] {
            assert!(!public(private.parse().unwrap()), "{private}");
        }
        for open in [
            "93.184.215.14",
            "1.1.1.1",
            "2606:4700::1111",
            "::ffff:1.1.1.1",
            "64:ff9b::101:101",
            "2a00:1450:4001::200e",
            "2002:101:101::1",
        ] {
            assert!(public(open.parse().unwrap()), "{open}");
        }
    }

    /// The rows of the v1.9.3 comparison (`diag-saves.md`), on the desktop
    /// and on Android alike, as v1.9.3's one HTTP client saved them on both:
    /// the user's Save reaches whatever address v1.9.3 reached, the user's
    /// network and device included; the app or a page on its own reaches
    /// public https only. Certificates, the size cap and the picture check
    /// are not this decision (rows decided there say so).
    #[test]
    fn who_asked_decides_where_a_linked_picture_comes_from_as_in_v1_9_3() {
        use LinkedAsk::{ByTheApp, ByTheUsersSave};
        // (row, address, saved by the user's Save, fetched for the app)
        let rows = [
            (
                "public https, CORS",
                "https://pictures.example.org/png.png",
                true,
                true,
            ),
            (
                "public http, no CORS",
                "http://www.example.com/logo.png",
                true,
                false,
            ),
            (
                "redirect to same-origin https",
                "https://pictures.example.org/redirect-to",
                true,
                true,
            ),
            (
                "text/plain picture",
                "https://pictures.example.org/base64/x",
                true,
                true,
            ),
            // Refused by its certificate, not here, in both versions.
            (
                "private CA on this device",
                "https://localhost:18649/test.png",
                true,
                false,
            ),
            (
                "self-signed on this device",
                "https://localhost:18650/test.png",
                true,
                false,
            ),
            // Refused by the size cap after the decision, in 2.0.
            (
                "60 MiB JPEG",
                "https://upload.example.org/quarry.jpg",
                true,
                true,
            ),
            (
                "public https, no CORS",
                "https://www.example.com/logo.png",
                true,
                true,
            ),
            // The user's own network and device: v1.9.3 saved them.
            (
                "home server by address",
                "http://192.168.77.20/photo.png",
                true,
                false,
            ),
            (
                "office intranet by name",
                "https://intranet.corp.example/a.png",
                true,
                true,
            ),
            (
                "intranet over http",
                "http://10.20.30.4:8080/a.png",
                true,
                false,
            ),
            ("this device", "http://127.0.0.1:8080/a.png", true, false),
            ("this device by name", "http://localhost/a.png", true, false),
            ("unique local IPv6", "http://[fd00::1]/a.png", true, false),
            (
                "link-local",
                "http://169.254.169.254/latest/meta-data",
                true,
                false,
            ),
            ("private https", "https://192.168.77.1/a.png", true, false),
            // Never: credentials in the address, other schemes.
            (
                "user and password",
                "http://user:secret@example.org/a.png",
                false,
                false,
            ),
            ("user only", "https://user@example.org/a.png", false, false),
            ("ftp", "ftp://example.org/a.png", false, false),
        ];
        for platform in ["desktop", "android"] {
            for (row, address, by_save, by_app) in rows {
                assert_eq!(
                    linked_destination(&url(address), ByTheUsersSave).is_ok(),
                    by_save,
                    "{platform}, the user's Save: {row}"
                );
                assert_eq!(
                    linked_destination(&url(address), ByTheApp).is_ok(),
                    by_app,
                    "{platform}, on the app's own: {row}"
                );
            }
        }
    }

    #[tokio::test]
    async fn a_name_that_resolves_to_this_device_is_refused_for_a_linked_picture() {
        use reqwest::dns::Resolve;
        let refused = PublicOnly
            .resolve("localhost".parse().unwrap())
            .await
            .err()
            .unwrap();
        assert!(refused.is::<LinkedRefused>());
        // The client resolves through it: a name of this device is refused
        // before anything connects, and the error says why.
        let client = linked_client_where(None, true).unwrap();
        let error = client
            .get("http://localhost:9/a.png")
            .send()
            .await
            .unwrap_err();
        assert!(refused_linked(&error), "{error:?}");
    }

    /// A server that answers `/start` with a redirect to `location`, and
    /// anything else with a picture, and reports each request it reads.
    async fn linking(
        location: String,
    ) -> (
        std::net::SocketAddr,
        tokio::sync::mpsc::UnboundedReceiver<String>,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (seen, requests) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = [0u8; 4096];
                let read = socket.read(&mut request).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&request[..read]).into_owned();
                // Through a proxy the request names the whole address.
                let first = request.lines().next().unwrap_or_default();
                let answer = if first.starts_with("GET ") && first.contains("/start") {
                    format!(
                        "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok".to_owned()
                };
                let _ = seen.send(request);
                let _ = socket.write_all(answer.as_bytes()).await;
            }
        });
        (address, requests)
    }

    #[tokio::test]
    async fn a_linked_picture_is_not_followed_to_the_users_network_or_with_credentials() {
        // The first address is checked before the client is used; here a
        // server on this device stands in for a public site that redirects.
        for location in [
            "https://10.1.2.3/a.png",
            "https://192.168.77.1/a.png",
            "https://[fd00::1]/a.png",
            "https://localhost/a.png",
            "https://user:secret@example.org/a.png",
            "http://10.1.2.3/a.png",
            "http://localhost/a.png",
            "http://user:secret@example.org/a.png",
        ] {
            let (address, mut requests) = linking(location.to_owned()).await;
            let client = linked_client_where(None, true).unwrap();
            let start = url(&format!("http://{address}/start"));
            let failure = linked_get_where(
                &client,
                start.clone(),
                |hop| {
                    if *hop == start {
                        Ok(())
                    } else {
                        linked_destination(hop, LinkedAsk::ByTheApp)
                    }
                },
                false,
            )
            .await
            .unwrap_err();
            assert!(
                matches!(failure, LinkedFailure::Refused),
                "{location}: {failure:?}"
            );
            assert!(requests.recv().await.unwrap().starts_with("GET /start"));
        }
    }

    #[tokio::test]
    async fn no_referer_goes_with_a_linked_picture() {
        let (address, mut requests) = linking("/end?signed=secret".to_owned()).await;
        let client = linked_client_where(None, false).unwrap();
        let answer = linked_get_where(
            &client,
            url(&format!("http://{address}/start?token=secret")),
            |_| Ok(()),
            false,
        )
        .await
        .unwrap();
        assert_eq!(answer.status(), 200);
        requests.recv().await.unwrap();
        let followed = requests.recv().await.unwrap();
        assert!(followed.starts_with("GET /end"), "{followed}");
        assert!(
            !followed.to_ascii_lowercase().contains("referer"),
            "{followed}"
        );
    }

    /// Without the user's Save behind it, a redirect from https down to
    /// plain http is refused like any cleartext address.
    #[tokio::test]
    async fn a_linked_picture_is_not_followed_to_cleartext_without_the_users_save() {
        let (address, mut requests) = linking("http://93.184.215.14/a.png".to_owned()).await;
        let client = linked_client_where(None, true).unwrap();
        let start = url(&format!("http://{address}/start"));
        let failure = linked_get_where(
            &client,
            start.clone(),
            |hop| {
                if *hop == start {
                    Ok(())
                } else {
                    linked_destination(hop, LinkedAsk::ByTheApp)
                }
            },
            false,
        )
        .await
        .unwrap_err();
        assert!(matches!(failure, LinkedFailure::Refused), "{failure:?}");
        assert!(requests.recv().await.unwrap().starts_with("GET /start"));
    }

    /// Through a proxy, which would resolve a name itself, a name that
    /// resolves here to this device is refused before anything is sent, at
    /// the first address and at a redirect.
    #[tokio::test]
    async fn through_a_proxy_a_name_of_the_users_network_is_refused_first() {
        let (address, mut requests) = linking(format!("http://localhost:{}/end", 9)).await;
        // A proxy that is the fake site itself: it sees every request.
        let client = linked_client_where(Some(format!("http://{address}")), false).unwrap();
        let failure = linked_get_where(&client, url("http://localhost/a.png"), |_| Ok(()), true)
            .await
            .unwrap_err();
        assert!(matches!(failure, LinkedFailure::Refused), "{failure:?}");
        // A public address goes through the proxy, and its redirect to a
        // name of this device stops there.
        let failure =
            linked_get_where(&client, url("http://93.184.215.14/start"), |_| Ok(()), true)
                .await
                .unwrap_err();
        assert!(matches!(failure, LinkedFailure::Refused), "{failure:?}");
        let seen = requests.recv().await.unwrap();
        assert!(seen.starts_with("GET http://93.184.215.14/start"), "{seen}");
        assert!(
            requests.try_recv().is_err(),
            "a request went to this device"
        );
    }

    /// The user's Save follows a redirect from a public address to one on
    /// their own network or device, as v1.9.3's client did, and to a plain
    /// http address; never to an address with credentials in it.
    #[tokio::test]
    async fn the_users_save_follows_redirects_as_v1_9_3_did() {
        let (address, mut requests) = linking("/end".to_owned()).await;
        let client = linked_client(None, LinkedAsk::ByTheUsersSave).unwrap();
        let answer = linked_get(
            &client,
            url(&format!("http://{address}/start")),
            LinkedAsk::ByTheUsersSave,
            false,
        )
        .await
        .unwrap();
        assert_eq!(answer.status(), 200);
        assert!(requests.recv().await.unwrap().starts_with("GET /start"));
        assert!(requests.recv().await.unwrap().starts_with("GET /end"));
        // On the app's own, the same address is refused before anything is
        // sent.
        let client = linked_client(None, LinkedAsk::ByTheApp).unwrap();
        let failure = linked_get(
            &client,
            url(&format!("http://{address}/start")),
            LinkedAsk::ByTheApp,
            false,
        )
        .await
        .unwrap_err();
        assert!(matches!(failure, LinkedFailure::Refused), "{failure:?}");
        assert!(requests.try_recv().is_err());
        // A redirect to an address with credentials in it is not followed.
        let (address, mut requests) =
            linking("http://user:secret@127.0.0.1:9/a.png".to_owned()).await;
        let client = linked_client(None, LinkedAsk::ByTheUsersSave).unwrap();
        let failure = linked_get(
            &client,
            url(&format!("http://{address}/start")),
            LinkedAsk::ByTheUsersSave,
            false,
        )
        .await
        .unwrap_err();
        assert!(matches!(failure, LinkedFailure::Refused), "{failure:?}");
        assert!(requests.recv().await.unwrap().starts_with("GET /start"));
    }

    /// What a client sends on an HTTP/2 connection, read as it comes:
    /// whether a ping (not an answer to one) is among it.
    struct Pings {
        preface_left: usize,
        header: Vec<u8>,
        payload_left: usize,
    }

    impl Pings {
        fn new() -> Self {
            // The client's connection preface comes before its frames.
            Self {
                preface_left: 24,
                header: Vec::new(),
                payload_left: 0,
            }
        }

        fn in_(&mut self, mut bytes: &[u8]) -> bool {
            let mut ping = false;
            while !bytes.is_empty() {
                let skip = if self.preface_left > 0 {
                    &mut self.preface_left
                } else {
                    &mut self.payload_left
                };
                if *skip > 0 {
                    let n = (*skip).min(bytes.len());
                    *skip -= n;
                    bytes = &bytes[n..];
                    continue;
                }
                let n = (9 - self.header.len()).min(bytes.len());
                self.header.extend_from_slice(&bytes[..n]);
                bytes = &bytes[n..];
                if let [a, b, c, kind, flags, ..] = self.header[..] {
                    if self.header.len() < 9 {
                        continue;
                    }
                    // PING (type 6) without ACK (flag 1).
                    ping |= kind == 6 && flags & 1 == 0;
                    self.payload_left = usize::from(a) << 16 | usize::from(b) << 8 | usize::from(c);
                    self.header.clear();
                }
            }
            ping
        }
    }

    /// An HTTP/2 homeserver at `localhost`, with a certificate made for the
    /// test, that [`trusting`] clients trust.
    struct H2Homeserver {
        port: u16,
        certificate: rustls::pki_types::CertificateDer<'static>,
        /// How many requests came.
        asked: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    }

    /// An [`H2Homeserver`] that refuses the first `refusals` requests
    /// (`REFUSED_STREAM`: it did nothing with them) and answers the others
    /// with `{}` after `answer_after`. Each time the client pings, the link
    /// stalls: nothing reaches the client for `stall`, the ping's answer
    /// included.
    async fn h2_homeserver(
        answer_after: std::time::Duration,
        refusals: usize,
        stall: std::time::Duration,
    ) -> H2Homeserver {
        use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
        use std::sync::{
            Arc, Mutex,
            atomic::{AtomicUsize, Ordering},
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let made = rcgen::generate_simple_self_signed(vec!["localhost".to_owned()]).unwrap();
        let certificate = CertificateDer::from(made.cert.der().to_vec());
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(made.key_pair.serialize_der()));
        let mut config = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![certificate.clone()], key)
        .unwrap();
        config.alpn_protocols = vec![b"h2".to_vec()];
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let asked = Arc::new(AtomicUsize::new(0));
        let counted = asked.clone();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let Ok(tls) = acceptor.accept(socket).await else {
                    continue;
                };
                // The link: the client's side, through the stall, to the
                // homeserver's side.
                let (link, homeserver) = tokio::io::duplex(1 << 20);
                let (mut from_client, mut to_client) = tokio::io::split(tls);
                let (mut from_homeserver, mut to_homeserver) = tokio::io::split(link);
                let stalled_until = Arc::new(Mutex::new(None::<tokio::time::Instant>));
                let stalls = stalled_until.clone();
                tokio::spawn(async move {
                    let mut pings = Pings::new();
                    let mut buffer = vec![0u8; 64 * 1024];
                    while let Ok(n @ 1..) = from_client.read(&mut buffer).await {
                        if pings.in_(&buffer[..n]) && !stall.is_zero() {
                            *stalls.lock().unwrap() = Some(tokio::time::Instant::now() + stall);
                        }
                        if to_homeserver.write_all(&buffer[..n]).await.is_err() {
                            break;
                        }
                    }
                });
                tokio::spawn(async move {
                    let mut buffer = vec![0u8; 64 * 1024];
                    while let Ok(n @ 1..) = from_homeserver.read(&mut buffer).await {
                        let until = *stalled_until.lock().unwrap();
                        if let Some(until) = until {
                            tokio::time::sleep_until(until).await;
                        }
                        if to_client.write_all(&buffer[..n]).await.is_err()
                            || to_client.flush().await.is_err()
                        {
                            break;
                        }
                    }
                });
                let counted = counted.clone();
                tokio::spawn(async move {
                    let Ok(mut connection) = h2::server::handshake(homeserver).await else {
                        return;
                    };
                    while let Some(Ok((_, mut respond))) = connection.accept().await {
                        if counted.fetch_add(1, Ordering::SeqCst) < refusals {
                            respond.send_reset(h2::Reason::REFUSED_STREAM);
                            continue;
                        }
                        tokio::spawn(async move {
                            tokio::time::sleep(answer_after).await;
                            let response = matrix_sdk::ruma::exports::http::Response::builder()
                                .header("content-type", "application/json")
                                .body(())
                                .unwrap();
                            if let Ok(mut body) = respond.send_response(response, false) {
                                let _ = body
                                    .send_data(matrix_sdk::bytes::Bytes::from_static(b"{}"), true);
                            }
                        });
                    }
                });
            }
        });
        H2Homeserver {
            port,
            certificate,
            asked,
        }
    }

    /// A client as [`client_where`] makes them (for requests with a body
    /// when `bodies`), that trusts `homeserver`'s certificate.
    fn trusting(homeserver: &H2Homeserver, bodies: bool) -> reqwest::Client {
        trusts(
            homeserver,
            client_builder(false, None, redirects(false, bodies), bodies).unwrap(),
        )
    }

    fn trusts(homeserver: &H2Homeserver, client: reqwest::ClientBuilder) -> reqwest::Client {
        client
            .tls_certs_merge(vec![
                reqwest::Certificate::from_der(&homeserver.certificate).unwrap(),
            ])
            .build()
            .unwrap()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_ping_answered_late_fails_no_request_on_the_connection() {
        use std::time::Duration;
        // The homeserver takes longer than PING_INTERVAL to answer, and holds
        // the ping reply for ~120 ms (under PING_ANSWER_WAIT = 350 ms in tests).
        let homeserver =
            h2_homeserver(Duration::from_millis(300), 0, Duration::from_millis(120)).await;
        let client = trusting(&homeserver, false);
        let started = std::time::Instant::now();
        let response = client
            .get(format!(
                "https://localhost:{}/_matrix/client/versions",
                homeserver.port
            ))
            .send()
            .await
            .expect("answered on the connection whose ping came late");
        assert_eq!(response.version(), reqwest::Version::HTTP_2);
        assert_eq!(response.text().await.unwrap(), "{}");
        assert!(started.elapsed() >= Duration::from_millis(280));
    }

    /// A long poll on a connection that died without a word ends once a ping
    /// went unanswered, long before its own time, and with no other request
    /// sent to find out.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_long_poll_on_a_dead_connection_ends_by_the_ping_alone() {
        use std::{sync::atomic::Ordering, time::Duration};
        let homeserver = h2_homeserver(Duration::from_secs(30), 0, Duration::from_secs(60)).await;
        let client = trusting(&homeserver, true);
        let started = std::time::Instant::now();
        client
            .post(format!(
                "https://localhost:{}/_matrix/client/v3/sync",
                homeserver.port
            ))
            .body("{}")
            .send()
            .await
            .expect_err("the connection is dead");
        let took = started.elapsed();
        assert!(took >= super::PING_ANSWER_WAIT, "{took:?}");
        assert!(took < Duration::from_secs(5), "{took:?}");
        assert_eq!(homeserver.asked.load(Ordering::SeqCst), 1);
    }

    /// The answer to a ping waits behind a large file on a slow link: that ends
    /// the connection of a message, not the one of an upload, which has one of
    /// its own.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_ping_answered_much_later_fails_no_upload() {
        use std::time::Duration;
        let late = super::PING_ANSWER_WAIT * 2;
        let homeserver = h2_homeserver(super::PING_INTERVAL * 2, 0, late).await;
        let url =
            |to: &H2Homeserver| format!("https://localhost:{}/_matrix/media/v3/upload", to.port);
        trusting(&homeserver, true)
            .post(url(&homeserver))
            .body("a file")
            .send()
            .await
            .expect_err("a message's connection is taken for dead");
        let uploads = trusts(&homeserver, upload_builder(false, None).unwrap());
        uploads
            .post(url(&homeserver))
            .body("a file")
            .send()
            .await
            .expect("an upload waits longer");

        // Not for ever.
        let homeserver = h2_homeserver(super::PING_INTERVAL * 2, 0, Duration::from_secs(60)).await;
        let uploads = trusts(&homeserver, upload_builder(false, None).unwrap());
        let started = std::time::Instant::now();
        uploads
            .post(url(&homeserver))
            .body("a file")
            .send()
            .await
            .expect_err("the connection is dead");
        assert!(started.elapsed() < super::UPLOAD_STILL * 2);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stream_refused_unprocessed_goes_again_only_without_a_body() {
        use std::{sync::atomic::Ordering, time::Duration};
        let homeserver = h2_homeserver(Duration::ZERO, 1, Duration::ZERO).await;
        let url = format!(
            "https://localhost:{}/_matrix/client/v3/sync",
            homeserver.port
        );
        let response = trusting(&homeserver, false)
            .get(&url)
            .send()
            .await
            .expect("sent again by itself");
        assert_eq!(response.version(), reqwest::Version::HTTP_2);
        assert_eq!(homeserver.asked.load(Ordering::SeqCst), 2);

        // A body never goes again but by the SDK's decision.
        let homeserver = h2_homeserver(Duration::ZERO, 1, Duration::ZERO).await;
        let url = format!(
            "https://localhost:{}/_matrix/client/v3/rooms/!a:b.c/send/m.room.message/1",
            homeserver.port
        );
        trusting(&homeserver, true)
            .put(&url)
            .body(r#"{"msgtype":"m.text","body":"words"}"#)
            .send()
            .await
            .expect_err("sent once");
        assert_eq!(homeserver.asked.load(Ordering::SeqCst), 1);
    }
}
