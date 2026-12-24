//! The Dirac backend on a server of your own: [`dirac_core::Backend`] in a
//! process that serves the web client to browser tabs, every account
//! syncing whether or not a tab is open.
//!
//! - `/` and the rest: the built web client ([`web`]), its page marked as
//!   served by this server, which makes it talk to this backend.
//! - `/_dirac/ws`: the protocol over a WebSocket ([`socket`]). Each tab is a
//!   connection of its own to the one backend, as each window of the
//!   desktop app is.
//! - `/_dirac/media/...`: media by URL ([`media`]).
//! - `/_dirac/stage`: files handed to the backend, and `/_dirac/discard`
//!   those the page gave up on ([`stage`]).
//! - `/_dirac/tweets/...`: what a link preview shows of a tweet, from
//!   FxTwitter through the server ([`tweets`]).
//! - `/_dirac/signin`, `/_dirac/signout`: signing in to the server itself
//!   ([`auth`]); `/_dirac/health`, for a container's health check.
//! - `/_dirac/relay`, `/_dirac/relay/socket`, `/_dirac/call-relay.js`:
//!   Element Call's requests and signaling through the server ([`relay`]),
//!   and with calls `relay` its media through the TURN relay in [`turn`].
//!
//! The server speaks plain HTTP and expects a reverse proxy in front of it
//! for TLS (see [`guard`]).
//!
//! The desktop app serves its own backend to browser tabs the same way
//! ([`Server::for_tabs`], [`tabs`]): on loopback alone, with a one-time
//! token from the app in place of the secret.

pub mod app;
pub mod auth;
pub mod config;
pub mod https;
mod linked;
pub mod media;
mod neighbor;
mod page;
pub mod relay;
mod socket;
pub mod stage;
pub mod store_key;
pub mod tabs;
#[cfg(feature = "turn")]
pub mod turn;
mod tweets;
pub mod web;

use std::{
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use axum::{
    Router,
    body::Body,
    extract::{ConnectInfo, Request, State},
    http::{HeaderValue, Method, Response, StatusCode, header},
    middleware::{self, Next},
    response::IntoResponse,
    routing::{any, get, post},
};
use dirac_core::{Backend, host::native::DirHost};
use dirac_protocol::HostKind;

pub use config::Config;

/// How long a starting server waits for another process to let go of its
/// data folder.
const ROOT_LOCK_PATIENCE: Duration = Duration::from_secs(10);

/// How long the session a browser had over HTTP outlasts the last tab that
/// used it, once the browser went on to HTTPS: a tab may be loading again,
/// or be on its way too.
const LEFT_WITHIN: Duration = Duration::from_secs(5 * 60);
const LEFT_EVERY: Duration = Duration::from_secs(30);

/// Who the server serves.
pub enum Mode {
    /// A server of one's own: browsers sign in with its secret.
    Server,
    /// The desktop app's browser tabs: loopback alone, let in by a
    /// one-time token from the app.
    Tabs(Box<tabs::Tabs>, Arc<app::AppBridge>),
}

pub struct Server {
    pub backend: Backend,
    pub host: Arc<DirHost>,
    pub auth: auth::Auth,
    pub config: Config,
    pub mode: Mode,
    /// The app's mark, for the server's own pages.
    mark: String,
    web: web::Web,
    media: Arc<media::Cache>,
    pub stage: stage::Staging,
    /// Set once the server stops: every socket closes.
    pub closing: tokio::sync::watch::Sender<bool>,
    /// The key of each session signed out: its sockets close.
    pub signed_out: tokio::sync::broadcast::Sender<String>,
    /// What carries Element Call's requests, when calls go through the
    /// server.
    pub relay: Option<relay::Relay>,
    /// What carries a call's media, when calls go through the server.
    #[cfg(feature = "turn")]
    pub turn: Option<turn::Turn>,
    /// What Element Call's frame may reach.
    pub call_frame: web::CallFrame,
}

/// How a request reached the server.
#[derive(Clone, Copy, Debug)]
pub struct Reached {
    /// The browser's address, as the proxy in front tells it when trusted.
    pub client: IpAddr,
    /// Whether the browser's connection is TLS (through the proxy, or the
    /// desktop app's own).
    pub https: bool,
    /// Whether the peer is this machine, without a proxy that says otherwise.
    pub loopback: bool,
}

impl Server {
    /// Sets the server up: its folders, the sign-in secret, the web client
    /// and the backend, which starts every account.
    pub async fn start(config: Config) -> Result<Arc<Self>, String> {
        let root = config.data_dir.join("backend");
        prepare_private(&config.data_dir)
            .map_err(|e| format!("could not make {}: {e}", config.data_dir.display()))?;
        prepare_private(&root).map_err(|e| format!("could not make {}: {e}", root.display()))?;
        let store_key = match &config.store_key_file {
            Some(file) => Some(store_key::read(file)?),
            None => None,
        };
        let scheme_0_inside = store_key::check(
            &config.data_dir,
            store_key.as_ref(),
            config.store_key_file.as_deref(),
        )?;
        if store_key.is_none() {
            tracing::info!("no store key is given: the data is kept unencrypted");
        }
        let secret = auth::load_or_make_secret(&config.secret_file)?;
        let server_dir = config.data_dir.join("server");
        prepare_private(&server_dir)
            .map_err(|e| format!("could not make {}: {e}", server_dir.display()))?;
        let auth = auth::Auth::new(&secret, server_dir.join("sessions.json"));
        let stage = stage::Staging::new(server_dir.join("staging"))?;
        let web = web::Web::load(&config.web_dir, config.calls)?;
        let call_frame = web::CallFrame::of(config.calls, config.proxy.is_some());
        if call_frame == web::CallFrame::Open {
            tracing::warn!(
                "with DIRAC_SERVER_PROXY, Element Call's requests do not go through this server: \
                 calls connect each browser to the call service and the SFU directly"
            );
        }
        let relay = match call_frame {
            web::CallFrame::Relayed => Some(relay::Relay::new(
                config.relay_private,
                config.proxy.as_deref(),
            )?),
            _ => None,
        };
        #[cfg(feature = "turn")]
        let turn = if config.calls == config::Calls::Relay {
            if config.proxy.is_some() {
                return Err("calls go through the server (DIRAC_SERVER_CALLS=relay, the default), and a call's media, \
                     UDP, cannot go through DIRAC_SERVER_PROXY. Route the whole container instead, or set \
                     DIRAC_SERVER_CALLS=off, or direct (the call's server then sees each device's address)"
                    .to_owned());
            }
            let turn = turn::Turn::start(
                config.turn_listen,
                config.turn_relay_ip,
                config.relay_private,
            )
            .await?;
            // In a container the port must be published, which the server
            // cannot see from inside.
            let published = if std::path::Path::new("/.dockerenv").exists() {
                format!(
                    " (from a container: publish {0}/udp, \"{0}:{0}/udp\" in compose.yaml)",
                    turn.port
                )
            } else {
                String::new()
            };
            tracing::info!(
                port = turn.port,
                "calls go through this server: browsers must reach UDP port {} at {}{published}; \
                 a call that cannot fails and says so",
                turn.port,
                config
                    .turn_host
                    .as_deref()
                    .unwrap_or("the host they open the server at"),
            );
            if let Some(warning) = turn_unreachable(&config, turn.port) {
                tracing::warn!("{warning}");
            }
            Some(turn)
        } else {
            None
        };
        #[cfg(not(feature = "turn"))]
        if config.calls == config::Calls::Relay {
            return Err(
                "this build has no TURN call relay; set DIRAC_SERVER_CALLS=direct or off"
                    .to_owned(),
            );
        }
        let mut host = DirHost::new(&root, config.device_name.clone())
            .with_kind(HostKind::Bouncer)
            .with_proxy(config.proxy.clone())
            .with_store_key(store_key.clone())
            .with_scheme_0_inside(scheme_0_inside);
        // The live tests' accounts turn idle sooner than in use.
        if let Some(seconds) = std::env::var("DIRAC_TEST_IDLE_AFTER_SECS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
        {
            host = host.with_idle_after(std::time::Duration::from_secs(seconds));
        }
        let host = Arc::new(host);
        host.take_root_lock(ROOT_LOCK_PATIENCE)?;
        // Before anything opens the stores, and with the folder locked. A
        // server that encrypts nothing offers no pre-fetch.
        if let Some(key) = &store_key {
            store_key::upgrade(&config.data_dir, &root, key)?;
            host.open_prefetch()?;
        }
        // Started as this very program, which an upgrade of the file on
        // disk does not change. A server runs on Linux; elsewhere, for
        // development, it starts none.
        #[cfg(target_os = "linux")]
        if let Some(prefetch) = dirac_core::host::Host::prefetch(host.as_ref()) {
            prefetch
                .set_thumbnail_worker("/proc/self/exe", [dirac_core::prefetch::thumbnail::WORKER]);
        }
        let backend = Backend::start(host.clone())
            .await
            .map_err(|e| format!("the backend did not start: {e}"))?;
        Ok(Arc::new(Self {
            relay,
            #[cfg(feature = "turn")]
            turn,
            call_frame,
            ..Self::make(backend, host, auth, config, Mode::Server, web, stage)
        }))
    }

    /// A server without calls of its own: what `start` and `for_tabs` set
    /// up their calls on.
    fn make(
        backend: Backend,
        host: Arc<DirHost>,
        auth: auth::Auth,
        config: Config,
        mode: Mode,
        web: web::Web,
        stage: stage::Staging,
    ) -> Self {
        let mark = page::mark(&web);
        let media = Arc::new(media::Cache::default());
        // Clear Cache empties the memory too; the host may outlive this.
        let copies = Arc::downgrade(&media);
        host.on_media_cleared(move |account| {
            copies
                .upgrade()
                .inspect(|copies| copies.forget_account(account))
                .is_some()
        });
        Self {
            backend,
            host,
            auth,
            config,
            mode,
            mark,
            web,
            media,
            stage,
            closing: tokio::sync::watch::Sender::new(false),
            signed_out: tokio::sync::broadcast::Sender::new(16),
            relay: None,
            #[cfg(feature = "turn")]
            turn: None,
            call_frame: web::CallFrame::Off,
        }
    }

    /// The desktop app's browser tabs, on the app's own `backend` and
    /// `host`, listening on `port` of loopback: their sessions and staged
    /// files are kept in `dir`, the web client comes from `assets`.
    pub fn for_tabs(
        backend: Backend,
        host: Arc<DirHost>,
        dir: &std::path::Path,
        port: u16,
        assets: web::Assets,
    ) -> Result<Arc<Self>, String> {
        Self::for_tabs_of(backend, host, dir, port, assets, Default::default())
    }

    /// [`Server::for_tabs`], with the app's commands and notices for its
    /// tabs in `bridge` ([`app::AppBridge`]).
    pub fn for_tabs_of(
        backend: Backend,
        host: Arc<DirHost>,
        dir: &std::path::Path,
        port: u16,
        assets: web::Assets,
        bridge: Arc<app::AppBridge>,
    ) -> Result<Arc<Self>, String> {
        prepare_private(dir).map_err(|e| format!("could not make {}: {e}", dir.display()))?;
        // The secret is never asked for: it only ties the sessions to this
        // folder, and a new one (turning the tabs off and on) ends them.
        let secret_file = dir.join("secret");
        let secret = auth::load_or_make_secret(&secret_file)?;
        let name = tabs::load_or_make_name(&dir.join("name"))?;
        let auth = auth::Auth::new(&secret, dir.join("sessions.json"));
        let stage = stage::Staging::new(dir.join("staging"))?;
        // Element Call's requests and signaling go through the app, as on a
        // server with calls `direct`: the call service and the SFU never see
        // the tabs' page, whose address is the tabs' secret name. Its media
        // goes from this computer to the SFU, as the app's window sends it.
        let calls = config::Calls::Direct;
        let web = web::Web::from_assets(assets, calls)?;
        // Through the app's proxy, as everything else the app asks for.
        let proxy = dirac_core::host::Host::proxy(host.as_ref());
        let relay = relay::Relay::new(false, proxy.as_deref())?;
        let config = Config {
            listen: SocketAddr::from(([127, 0, 0, 1], port)),
            data_dir: dir.to_owned(),
            web_dir: dir.to_owned(),
            secret_file,
            origin: None,
            trusted_proxies: Vec::new(),
            allow_http: false,
            device_name: String::new(),
            proxy: None,
            store_key_file: None,
            calls,
            turn_listen: SocketAddr::from(([127, 0, 0, 1], 0)),
            turn_host: None,
            turn_relay_ip: None,
            relay_private: false,
        };
        Ok(Arc::new(Self {
            relay: Some(relay),
            call_frame: web::CallFrame::Relayed,
            ..Self::make(
                backend,
                host,
                auth,
                config,
                Mode::Tabs(Box::new(tabs::Tabs::new(name, port)), bridge),
                web,
                stage,
            )
        }))
    }

    /// The `Set-Cookie` value that keeps a session, or with `None` ends it.
    /// The desktop app's tabs keep theirs for their own name
    /// (`tabs::Tabs::origin`), which no other port of this machine has.
    pub fn set_cookie(&self, token: Option<&str>, https: bool) -> String {
        match self.tabs() {
            Some(tabs) => auth::set_named_cookie(tabs.cookie_name(https), token, https),
            None => auth::set_cookie(token, https),
        }
    }

    /// Every value a `Cookie` header gives the session's cookie: a browser
    /// may send more than one of a name (another `.localhost` page can set
    /// one for `Domain=localhost` in Safari), and the first is not the one
    /// to trust.
    fn cookie_values<'a>(&self, header: &'a str) -> Vec<&'a str> {
        match self.tabs() {
            Some(tabs) => auth::named_cookie_values(
                header,
                &[tabs.cookie_name(true), tabs.cookie_name(false)],
            )
            .collect(),
            None => auth::named_cookie_values(header, &[auth::SECURE_COOKIE, auth::PLAIN_COOKIE])
                .collect(),
        }
    }

    /// The browser tabs' state, when this serves the desktop app's tabs.
    pub fn tabs(&self) -> Option<&tabs::Tabs> {
        match &self.mode {
            Mode::Tabs(tabs, _) => Some(tabs),
            Mode::Server => None,
        }
    }

    /// The desktop app's commands and notices for its tabs; none on a
    /// Dirac server, which has no app.
    pub fn app_bridge(&self) -> Option<&Arc<app::AppBridge>> {
        match &self.mode {
            Mode::Tabs(_, bridge) => Some(bridge),
            Mode::Server => None,
        }
    }

    /// The routes.
    pub fn router(self: &Arc<Self>) -> Router {
        let guarded = Router::new()
            // Over HTTP/2 a socket opens with `CONNECT`, not `GET`.
            .route("/_dirac/ws", any(socket::upgrade))
            .route("/_dirac/media/{*path}", any(media_route))
            .route("/_dirac/linked", get(linked::route))
            .route("/_dirac/stage", post(stage::route))
            .route("/_dirac/discard", post(stage::discard))
            .route("/_dirac/tweets/api/{*path}", get(tweets::api))
            .route("/_dirac/tweets/media", get(tweets::media))
            .route("/_dirac/signout", post(page::sign_out))
            .route("/_dirac/relay", any(relay::route))
            .route("/_dirac/relay/socket", any(relay::socket))
            .route("/_dirac/move", post(page::depart))
            .route("/_dirac/app/notices", get(app::notices))
            .route("/_dirac/app/{name}", post(app::command))
            .route(page::OPENING_PATH, get(page::opening))
            .route(page::TABS_SCRIPT_PATH, get(page::tabs_script))
            .route(relay::FRAME_SCRIPT_PATH, get(relay::frame_script))
            // What a tab asks once its socket is lost: whether the server
            // still knows this browser (401 if not).
            .route("/_dirac/session", get(|| async { StatusCode::NO_CONTENT }))
            .fallback(app_route)
            .layer(middleware::from_fn_with_state(self.clone(), guard));
        Router::new()
            .route("/_dirac/health", get(health))
            .route(
                "/_dirac/signin",
                get(page::sign_in_page).post(page::sign_in),
            )
            .route(page::OPEN_PATH, get(page::open))
            .route("/_dirac/secure", get(page::secure))
            .route("/_dirac/arrive", get(page::arrive))
            .merge(guarded)
            .layer(middleware::from_fn_with_state(self.clone(), transport))
            .with_state(self.clone())
    }

    /// How a request reached the server, given its peer and headers.
    pub fn reached(&self, peer: &https::Peer, headers: &http::HeaderMap) -> Reached {
        let peer_ip = config::canonical(peer.address.ip());
        let proxied = self
            .config
            .trusted_proxies
            .iter()
            .any(|net| net.contains(peer_ip));
        let forwarded = |name: &str| {
            headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned)
        };
        if proxied && let Some(proto) = forwarded("x-forwarded-proto") {
            let client = forwarded("x-forwarded-for")
                .and_then(|list| list.rsplit(',').next().map(|s| s.trim().to_owned()))
                .and_then(|ip| ip.parse().ok())
                .map(config::canonical)
                .unwrap_or(peer_ip);
            return Reached {
                client,
                https: proto.trim().eq_ignore_ascii_case("https"),
                loopback: false,
            };
        }
        Reached {
            client: peer_ip,
            https: peer.tls,
            loopback: peer_ip.is_loopback(),
        }
    }

    /// The origin pages of this server have: the one configured, or the
    /// one the request names, over the scheme it came by.
    pub fn origin(&self, reached: &Reached, headers: &http::HeaderMap) -> Option<String> {
        if let Some(tabs) = self.tabs() {
            return tabs.origin_of(headers.get(header::HOST)?.to_str().ok()?, reached.https);
        }
        if let Some(origin) = &self.config.origin {
            return Some(origin.clone());
        }
        let host = headers.get(header::HOST)?.to_str().ok()?;
        let scheme = if reached.https { "https" } else { "http" };
        Some(format!("{scheme}://{}", host.to_ascii_lowercase()))
    }

    /// Whether a request comes from a page of this server: its `Origin`
    /// is this server's.
    pub fn same_origin(&self, reached: &Reached, headers: &http::HeaderMap) -> bool {
        let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else {
            return false;
        };
        self.origin(reached, headers)
            .is_some_and(|own| own == origin.to_ascii_lowercase())
    }

    /// The session cookie's value, if it names a live session.
    pub fn session(&self, headers: &http::HeaderMap) -> Option<String> {
        self.live_session(headers).map(|(token, _)| token)
    }

    /// The live session a request carries, and whether its browser is due
    /// to get the cookie again.
    fn live_session(&self, headers: &http::HeaderMap) -> Option<(String, auth::Live)> {
        headers
            .get_all(header::COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|header| self.cookie_values(header))
            .find_map(|token| {
                if self.tabs().is_some_and(|tabs| tabs.signed_out(token)) {
                    self.end_session(auth::Auth::session_key(token));
                }
                Some((token.to_owned(), self.auth.live(token)?))
            })
    }

    /// Ends the session known by `key`, and closes its sockets.
    pub(crate) fn end_session(&self, key: String) {
        self.auth.end(&key);
        // Nobody may be listening.
        let _ = self.signed_out.send(key);
    }

    /// Ends the sessions over HTTP of browsers that went on to HTTPS, once no
    /// tab used them for `within`.
    pub fn end_left_sessions(&self, within: Duration) {
        for key in self.tabs().into_iter().flat_map(|tabs| tabs.left(within)) {
            self.end_session(key);
            tracing::debug!("a browser is over HTTPS alone now");
        }
    }

    /// Does so for as long as the tabs are served.
    async fn end_left_sessions_in_time(&self) -> ! {
        loop {
            tokio::time::sleep(LEFT_EVERY).await;
            self.end_left_sessions(LEFT_WITHIN);
        }
    }

    /// Stops every account's sync, before the process exits.
    pub async fn shutdown(&self) {
        #[cfg(feature = "turn")]
        if let Some(turn) = &self.turn {
            turn.close().await;
        }
        self.backend.shutdown().await;
    }
}

/// Makes a folder that only this user can open.
fn prepare_private(dir: &std::path::Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = std::fs::symlink_metadata(dir)?;
        if !meta.file_type().is_symlink() && meta.permissions().mode() & 0o077 != 0 {
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
        }
    }
    Ok(())
}

/// Refuses what came over plain HTTP from another machine: it would carry
/// the secret and the session in the clear, and the browser withholds from
/// such a page what calls and notifications need. Loopback, HTTPS through a
/// trusted proxy, or `DIRAC_SERVER_ALLOW_HTTP` pass.
async fn transport(
    State(server): State<Arc<Server>>,
    ConnectInfo(peer): ConnectInfo<https::Peer>,
    mut request: Request,
    next: Next,
) -> Response<Body> {
    // HTTP/2 names the host in the address instead.
    if !request.headers().contains_key(header::HOST)
        && let Some(host) = request.uri().authority()
        && let Ok(host) = HeaderValue::from_str(host.as_str())
    {
        request.headers_mut().insert(header::HOST, host);
    }
    let reached = server.reached(&peer, request.headers());
    // The desktop app's tabs: this machine alone, naming this listener by a
    // loopback name (a name of another site rebound to 127.0.0.1 is not).
    if server.tabs().is_some()
        && !(reached.loopback && server.origin(&reached, request.headers()).is_some())
    {
        return web::status(StatusCode::MISDIRECTED_REQUEST, "not Dirac's address");
    }
    // And this user alone. Where a browser is let in, a page says so.
    if server.tabs().is_some() && !peer.own && request.uri().path() != page::OPEN_PATH {
        return web::status(StatusCode::FORBIDDEN, page::ANOTHER_USER);
    }
    let health = request.uri().path() == "/_dirac/health";
    if !(reached.https || reached.loopback || server.config.allow_http || health) {
        return web::status(
            StatusCode::FORBIDDEN,
            "Dirac server: reach this server over HTTPS, through the reverse proxy in front of it.",
        );
    }
    request.extensions_mut().insert(reached);
    let host = if server.tabs().is_some() {
        web::Host::DesktopTab
    } else {
        web::Host::Server
    };
    let own_route = request.uri().path().starts_with("/_dirac/");
    let policy = web::host_policy(
        host,
        server.origin(&reached, request.headers()).as_deref(),
        request.uri().path(),
        server.call_frame,
    );
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    for (name, value) in web::host_headers(host) {
        headers.insert(name, value);
    }
    // Every answer is what its type says and nothing else, and one of the
    // server's routes that brings no policy of its own is no page.
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if own_route && !headers.contains_key(header::CONTENT_SECURITY_POLICY) {
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(web::NO_PAGE),
        );
    }
    // Beside the web client's own policy, which the browser holds too.
    if let Some(policy) = policy.and_then(|policy| HeaderValue::from_str(&policy).ok()) {
        headers.append(header::CONTENT_SECURITY_POLICY, policy);
    }
    // No Strict-Transport-Security: it holds for every port of the host's
    // name, and a server for one person often shares its machine with
    // services on plain HTTP. The proxy in front may add it.
    response
}

/// Lets through only requests of a signed-in browser, and of those only
/// the ones a page of this server sent where it matters: every request
/// that changes something, and the socket, must carry this server's
/// `Origin`.
async fn guard(
    State(server): State<Arc<Server>>,
    mut request: Request,
    next: Next,
) -> Response<Body> {
    let reached = *request
        .extensions()
        .get::<Reached>()
        .expect("the transport layer runs first");
    let wants_page = request.method() == Method::GET
        && !request.uri().path().starts_with("/_dirac/")
        && request
            .headers()
            .get(header::ACCEPT)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|accept| accept.contains("text/html"));
    let Some((session, live)) = server.live_session(request.headers()) else {
        if wants_page {
            return Response::builder()
                .status(StatusCode::SEE_OTHER)
                .header(header::LOCATION, "/_dirac/signin")
                .header(header::CACHE_CONTROL, "no-store")
                .body(Body::empty())
                .unwrap();
        }
        return web::status(
            StatusCode::UNAUTHORIZED,
            "sign in to the Dirac server first",
        );
    };
    if let Some(ConnectInfo(peer)) = request.extensions().get::<ConnectInfo<https::Peer>>() {
        peer.stays();
    }
    if let Some(tabs) = server.tabs() {
        tabs.used(&session, reached.https);
    }
    let reads = matches!(*request.method(), Method::GET | Method::HEAD);
    let upgrade = request.headers().contains_key(header::UPGRADE);
    if (!reads || upgrade) && !server.same_origin(&reached, request.headers()) {
        return web::status(
            StatusCode::FORBIDDEN,
            "this request does not come from this server's page",
        );
    }
    request.extensions_mut().insert(Session(session.clone()));
    let mut response = next.run(request).await;
    // A browser that went on to HTTPS with the session it had over HTTP, as
    // in earlier versions, gets its own with the app's page.
    if wants_page
        && reached.https
        && auth::came_after(&session).is_none()
        && let Some(tabs) = server.tabs()
    {
        let own = server
            .auth
            .new_session_after(&auth::Auth::session_key(&session));
        tabs.used(&own, true);
        if let Ok(value) = server.set_cookie(Some(&own), true).parse() {
            response.headers_mut().insert(header::SET_COOKIE, value);
        }
        return response;
    }
    // A browser in use gets its cookie again now and then, so that the
    // browser's own cap on a cookie's life is never reached. Not on a
    // socket's handshake, nor where the route set the cookie itself.
    if live.refresh
        && response.status() != StatusCode::SWITCHING_PROTOCOLS
        && !response.headers().contains_key(header::SET_COOKIE)
        && let Ok(value) = server.set_cookie(Some(&session), reached.https).parse()
    {
        response.headers_mut().insert(header::SET_COOKIE, value);
        server.auth.refreshed(&session);
    }
    response
}

/// The session of a signed-in request.
#[derive(Clone)]
pub struct Session(pub String);

async fn health(State(server): State<Arc<Server>>) -> impl IntoResponse {
    let _ = &server.backend;
    web::status(StatusCode::OK, "ok")
}

async fn app_route(State(server): State<Arc<Server>>, request: Request) -> Response<Body> {
    match *request.method() {
        Method::GET | Method::HEAD => {
            let call_head = server.relay.as_ref().map(|_| {
                let reached = request.extensions().get::<Reached>().copied();
                let page_host = reached
                    .and_then(|reached| server.origin(&reached, request.headers()))
                    .and_then(|origin| url::Url::parse(&origin).ok())
                    .and_then(|url| url.host_str().map(str::to_owned));
                let host = server.config.turn_host.clone().or(page_host);
                #[cfg(feature = "turn")]
                let ice = server.turn.as_ref().map(|turn| {
                    let (username, credential) = turn.credentials();
                    relay::TurnIce {
                        port: turn.port,
                        username,
                        credential,
                    }
                });
                #[cfg(not(feature = "turn"))]
                let ice = None;
                relay::frame_head(ice, host.as_deref())
            });
            let reached = request.extensions().get::<Reached>();
            let page_head = server
                .tabs()
                .filter(|_| reached.is_some_and(|reached| !reached.https))
                .and_then(tabs::Tabs::secure_origin)
                .map(|to| page::tabs_head(&to));
            server
                .web
                .serve(
                    request.uri().path(),
                    page_head.as_deref(),
                    call_head.as_deref(),
                )
                .await
        }
        _ => web::status(StatusCode::METHOD_NOT_ALLOWED, "only GET"),
    }
}

async fn media_route(State(server): State<Arc<Server>>, request: Request) -> Response<Body> {
    let path = request
        .uri()
        .path()
        .strip_prefix("/_dirac/media")
        .unwrap_or_default()
        .to_owned();
    let range = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    media::respond(
        &server.backend,
        &server.media,
        request.method(),
        &path,
        request.uri().query(),
        range.as_deref(),
    )
    .await
}

/// Serves until `stop` resolves, then stops every account's sync.
pub async fn serve(
    server: Arc<Server>,
    listener: tokio::net::TcpListener,
    stop: impl std::future::Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    let app = server
        .router()
        .into_make_service_with_connect_info::<https::Peer>();
    let closing = server.closing.clone();
    let stop = async move {
        stop.await;
        // Sockets stay open until told: the server would wait for them.
        closing.send_replace(true);
    };
    let serving = axum::serve(listener, app).with_graceful_shutdown(stop);
    let served = tokio::select! {
        served = serving => served,
        never = server.forget_left_files() => never,
    };
    server.shutdown().await;
    served
}

/// Serves the desktop app's browser tabs on `listener` until `stop`, when
/// every tab's socket closes: over HTTP, and over HTTPS while there is an
/// offer ([`tabs::Tabs::offer`]). The backend is the app's and goes on.
pub async fn serve_tabs(
    server: Arc<Server>,
    listener: tokio::net::TcpListener,
    stop: impl std::future::Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    let app = server
        .router()
        .into_make_service_with_connect_info::<https::Peer>();
    let closing = server.closing.clone();
    let tabs = server.clone();
    let newcomers = tabs.tabs().map(|t| t.newcomers.clone()).unwrap_or_default();
    let listener = https::BothListener::new(listener, newcomers, move || {
        tabs.tabs().and_then(|t| t.offered())
    })?;
    let stop = async move {
        stop.await;
        closing.send_replace(true);
    };
    let serving = axum::serve(listener, app).with_graceful_shutdown(stop);
    tokio::select! {
        served = serving => served,
        never = server.forget_left_files() => never,
        never = server.end_left_sessions_in_time() => never,
    }
}

/// What the server can tell at start of browsers not reaching its call
/// relay: it listens on loopback while the server takes browsers from
/// elsewhere.
#[cfg(feature = "turn")]
fn turn_unreachable(config: &config::Config, port: u16) -> Option<String> {
    (config.turn_listen.ip().is_loopback() && !config.listen.ip().is_loopback()).then(|| {
        format!(
            "the call relay listens on loopback ({}), which browsers on other devices cannot \
             reach: their calls will fail and say so. Set DIRAC_SERVER_TURN_LISTEN to \
             0.0.0.0:{port}, or set DIRAC_SERVER_CALLS=direct (the call's server then sees each \
             device's address)",
            config.turn_listen
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use dirac_core::host::Host as _;

    /// Clear Cache empties what the server keeps in memory of the account,
    /// and of no other.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_cleared_account_leaves_the_servers_memory() {
        let dir = std::env::temp_dir().join(format!("dirac-{}", dirac_core::util::random_id()));
        let host = Arc::new(DirHost::new(dir.join("data"), "Dirac test"));
        let backend = Backend::start(host.clone()).await.unwrap();
        let assets: web::Assets =
            Arc::new(|path| (path == "index.html").then(|| b"<html><head></head></html>".to_vec()));
        let server =
            Server::for_tabs(backend.clone(), host.clone(), &dir.join("tabs"), 0, assets).unwrap();
        for account in ["@a:example.org", "@b:example.org"] {
            server
                .media
                .keep(&format!("{account}\n/x?"), Arc::new(vec![1]));
        }
        host.media_cleared("@a:example.org");
        assert_eq!(server.media.kept_of("@a:example.org"), 0);
        assert_eq!(server.media.kept_of("@b:example.org"), 1);
        backend.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The tabs' listener has room for the browser whatever else is connected:
    /// a connection that brings no request of a browser that is let in ends
    /// after its time, and one that did stays as long as the browser keeps it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_connection_stays_once_a_browser_that_is_let_in_uses_it() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let dir = std::env::temp_dir().join(format!("dirac-{}", dirac_core::util::random_id()));
        let host = Arc::new(DirHost::new(dir.join("data"), "Dirac test"));
        let backend = Backend::start(host.clone()).await.unwrap();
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
        let tabs = server.tabs().unwrap();
        let named = format!("Host: {}:{}\r\n", tabs.name(), address.port());
        let cookie = format!(
            "Cookie: {}={}\r\n",
            tabs.cookie_name(false),
            server.auth.new_session()
        );
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(serve_tabs(server.clone(), listener, async move {
            let _ = stopped.await;
        }));
        let connect = async |begins: &str| {
            let mut stream = tokio::net::TcpStream::connect(address).await.unwrap();
            stream.write_all(begins.as_bytes()).await.unwrap();
            stream
        };
        let ask = async |stream: &mut tokio::net::TcpStream, path: &str, more: &str| {
            let request = format!("GET {path} HTTP/1.1\r\n{named}{more}\r\n");
            stream.write_all(request.as_bytes()).await.unwrap();
            let mut answer = vec![0; 4096];
            let read = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut answer));
            let read = read.await.expect("an answer in time").unwrap();
            String::from_utf8_lossy(&answer[..read]).into_owned()
        };

        let mut kept = connect("").await;
        let answer = ask(&mut kept, "/_dirac/session", &cookie).await;
        assert!(answer.starts_with("HTTP/1.1 204"), "{answer}");
        let mut unknown = connect("").await;
        let answer = ask(&mut unknown, "/_dirac/session", "").await;
        assert!(answer.starts_with("HTTP/1.1 401"), "{answer}");

        let mut others = vec![unknown];
        for n in 0..300 {
            // Nothing at all, the start of a request, the start of TLS.
            others.push(connect(["", "GET / HTTP/1.1\r\n", "\u{16}"][n % 3]).await);
        }
        // A new connection is answered at once beside them.
        let mut browser = connect("").await;
        let answer = ask(&mut browser, "/_dirac/session", &cookie).await;
        assert!(answer.starts_with("HTTP/1.1 204"), "{answer}");
        // They end by themselves (here after one second, or when they are
        // too many).
        let ended = async {
            for other in &mut others {
                let mut rest = Vec::new();
                let _ = other.read_to_end(&mut rest).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), ended)
            .await
            .expect("every connection without a browser ends");
        // The browser's are still there.
        for stream in [&mut kept, &mut browser] {
            let answer = ask(stream, "/_dirac/session", &cookie).await;
            assert!(answer.starts_with("HTTP/1.1 204"), "{answer}");
        }
        let _ = stop.send(());
        backend.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A listener whose connections are all of another user's programs.
    struct OfAnother(tokio::net::TcpListener);

    impl axum::serve::Listener for OfAnother {
        type Io = tokio::net::TcpStream;
        type Addr = https::Peer;

        async fn accept(&mut self) -> (Self::Io, Self::Addr) {
            let (stream, address) = axum::serve::Listener::accept(&mut self.0).await;
            (stream, https::Peer::of_another(address))
        }

        fn local_addr(&self) -> std::io::Result<Self::Addr> {
            self.0.local_addr().map(https::Peer::of_another)
        }
    }

    impl axum::extract::connect_info::Connected<axum::serve::IncomingStream<'_, OfAnother>>
        for https::Peer
    {
        fn connect_info(stream: axum::serve::IncomingStream<'_, OfAnother>) -> Self {
            stream.remote_addr().clone()
        }
    }

    /// The tabs are for the browsers of the app's own user, whatever a
    /// request asks for and brings.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_tabs_answer_the_apps_own_user() {
        let dir = std::env::temp_dir().join(format!("dirac-{}", dirac_core::util::random_id()));
        let host = Arc::new(DirHost::new(dir.join("data"), "Dirac test"));
        let backend = Backend::start(host.clone()).await.unwrap();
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
        let app = server
            .router()
            .into_make_service_with_connect_info::<https::Peer>();
        tokio::spawn(async move { axum::serve(OfAnother(listener), app).await });
        let tabs = server.tabs().unwrap();
        let cookie = format!("{}={}", tabs.cookie_name(false), server.auth.new_session());
        let token = tabs.mint();
        let client = reqwest::Client::builder()
            .resolve(tabs.name(), address)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        for path in [
            "/",
            "/_dirac/health",
            "/_dirac/session",
            "/_dirac/ws",
            "/_dirac/signin",
            "/_dirac/opening",
            "/_dirac/move",
            "/_dirac/app/notices",
            &format!("/_dirac/open?token={token}"),
        ] {
            let answer = client
                .get(format!("{}{path}", tabs.origin()))
                .header("cookie", &cookie)
                .send()
                .await
                .unwrap();
            assert_eq!(answer.status().as_u16(), 403, "{path}");
            assert!(answer.headers().get("set-cookie").is_none(), "{path}");
            let text = answer.text().await.unwrap();
            assert!(text.contains(page::ANOTHER_USER), "{path}: {text}");
        }
        assert!(tabs.redeem(&token), "the token is still the user's to use");
        backend.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The desktop app's tab server answers its tweet routes to a signed-in
    /// page of its own only: not without a session, and not to another
    /// site or another port of this machine, which a browser would send the
    /// cookie to. Nothing here reaches FxTwitter: every request is refused
    /// before it would be sent, or names something no tab may ask for.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_tabs_tweet_routes_answer_their_own_signed_in_page_only() {
        let dir = std::env::temp_dir().join(format!("dirac-{}", dirac_core::util::random_id()));
        let host = Arc::new(DirHost::new(dir.join("data"), "Dirac test"));
        let backend = Backend::start(host.clone()).await.unwrap();
        let assets: web::Assets =
            Arc::new(|path| (path == "index.html").then(|| b"<html><head></head></html>".to_vec()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = Server::for_tabs(
            backend.clone(),
            host.clone(),
            &dir.join("tabs"),
            address.port(),
            assets,
        )
        .unwrap();
        let tabs = server.tabs().unwrap();
        tabs.set_port(address.port());
        let origin = tabs.origin();
        let name = tabs.name().to_owned();
        let cookie = format!("{}={}", tabs.cookie_name(false), server.auth.new_session());
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(serve_tabs(server.clone(), listener, async move {
            let _ = stopped.await;
        }));
        let client = reqwest::Client::builder()
            .resolve(&name, address)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let bad_api = format!("{origin}/_dirac/tweets/api/someone/likes");
        let elsewhere = format!(
            "{origin}/_dirac/tweets/media?url={}",
            url::form_urlencoded::byte_serialize(b"https://example.org/a.png").collect::<String>()
        );
        let good_api = format!("{origin}/_dirac/tweets/api/someone/status/1");
        let status = |url: String, headers: Vec<(&'static str, String)>| {
            let client = client.clone();
            async move {
                let mut request = client.get(url);
                for (name, value) in headers {
                    request = request.header(name, value);
                }
                request.send().await.unwrap().status().as_u16()
            }
        };
        let own = || {
            vec![
                ("cookie", cookie.clone()),
                ("sec-fetch-site", "same-origin".to_owned()),
            ]
        };
        // No session.
        for url in [good_api.clone(), elsewhere.clone()] {
            assert_eq!(
                status(url, vec![("sec-fetch-site", "same-origin".to_owned())]).await,
                401
            );
        }
        // Another site, another port of this machine, the address bar, a
        // foreign Origin: refused with the cookie.
        for (header, value) in [
            ("sec-fetch-site", "cross-site"),
            ("sec-fetch-site", "same-site"),
            ("sec-fetch-site", "none"),
            ("origin", "http://127.0.0.1:9"),
        ] {
            for url in [good_api.clone(), elsewhere.clone()] {
                let mut headers = vec![("cookie", cookie.clone()), (header, value.to_owned())];
                if header == "origin" {
                    headers.push(("sec-fetch-site", "same-origin".to_owned()));
                }
                // What the user alone starts (Save Image As) may have a
                // picture: here one no tab may ask for, refused as such.
                let expected = if value == "none" && url == elsewhere {
                    400
                } else {
                    403
                };
                assert_eq!(status(url, headers).await, expected, "{header}: {value}");
            }
        }
        // Its own page: what no tab may ask for is refused before any
        // request leaves.
        assert_eq!(status(bad_api, own()).await, 400);
        assert_eq!(status(elsewhere, own()).await, 400);
        let mut twice = client.get(format!(
            "{origin}/_dirac/tweets/media?url={}",
            url::form_urlencoded::byte_serialize(b"https://video.twimg.com/a.mp4")
                .collect::<String>()
        ));
        for (name, value) in own() {
            twice = twice.header(name, value);
        }
        let twice = twice
            .header("range", "bytes=0-1")
            .header("range", "bytes=2-3")
            .send()
            .await
            .unwrap();
        assert_eq!(twice.status().as_u16(), 400);
        let _ = stop.send(());
        backend.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }
}
