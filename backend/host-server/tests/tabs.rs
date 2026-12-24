//! The desktop app's browser tabs, served by this crate on the app's own
//! backend: who gets in, and who does not. No homeserver is needed.

use std::{
    net::SocketAddr,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use dirac_core::{Backend, host::native::DirHost};
use dirac_host_server::{
    Server,
    https::{self, Certificate, Offer},
    serve_tabs,
    web::Assets,
};
use tokio_tungstenite::tungstenite::{self, client::IntoClientRequest};

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "dirac-tabs-test-{name}-{}",
        dirac_core::util::random_id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// The web client's real headers file, which the tabs serve as it is.
const HEADERS: &str = include_str!("../../../web/public/_headers");

/// The policy `_headers` gives the app's pages (`/*`) or Element Call's.
fn served_policy(call: bool) -> String {
    let rule = if call { "/public/element-call/*" } else { "/*" };
    let after = HEADERS
        .lines()
        .skip_while(|line| line.trim() != rule)
        .skip(1);
    for line in after {
        if let Some(policy) = line.trim().strip_prefix("Content-Security-Policy:") {
            return policy.trim().to_owned();
        }
    }
    panic!("no policy for {rule} in web/public/_headers");
}

/// Every policy an answer carries.
fn policies(response: &reqwest::Response) -> Vec<String> {
    response
        .headers()
        .get_all("content-security-policy")
        .iter()
        .map(|v| v.to_str().unwrap().to_owned())
        .collect()
}

fn assets() -> Assets {
    Arc::new(|path: &str| match path {
        "index.html" => Some(
            b"<!doctype html><html><head><title>Dirac</title></head><body>app</body></html>"
                .to_vec(),
        ),
        "assets/app.js" => Some(b"console.log(1)".to_vec()),
        "_headers" => Some(HEADERS.as_bytes().to_vec()),
        "public/element-call/index.html" => Some(
            b"<!doctype html><html><head><title>Call</title></head><body></body></html>".to_vec(),
        ),
        _ => None,
    })
}

struct Tabs {
    server: Arc<Server>,
    addr: SocketAddr,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    done: tokio::task::JoinHandle<()>,
}

impl Tabs {
    /// The tabs of `backend` on `port` (0: one the system picks).
    async fn start(
        backend: &Backend,
        host: &Arc<DirHost>,
        dir: &std::path::Path,
        port: u16,
    ) -> Self {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let server =
            Server::for_tabs(backend.clone(), host.clone(), dir, addr.port(), assets()).unwrap();
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let done = tokio::spawn(serve_tabs(server.clone(), listener, async move {
            let _ = stopped.await;
        }));
        let done = tokio::spawn(async move {
            done.await.unwrap().unwrap();
        });
        Self {
            server,
            addr,
            stop: Some(stop),
            done,
        }
    }

    /// The tabs' name and port, as a browser names them in `Host`.
    fn host(&self) -> String {
        format!(
            "{}:{}",
            self.server.tabs().unwrap().name(),
            self.addr.port()
        )
    }

    fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.host())
    }

    fn origin(&self) -> String {
        self.server.tabs().unwrap().origin()
    }

    /// A client that reaches the tabs' name here, as a browser resolves
    /// every `.localhost` name to loopback by itself.
    fn client(&self) -> reqwest::Client {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .resolve(self.server.tabs().unwrap().name(), self.addr)
            .build()
            .unwrap()
    }

    async fn stop(mut self) {
        let _ = self.stop.take().unwrap().send(());
        self.done.await.unwrap();
    }
}

fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap()
}

/// The session cookie a response sets, as `name=value`.
fn cookie_of(response: &reqwest::Response) -> Option<String> {
    let set = response.headers().get("set-cookie")?.to_str().ok()?;
    let pair = set.split(';').next()?.to_owned();
    (!pair.ends_with('=')).then_some(pair)
}

async fn socket(
    tabs: &Tabs,
    cookie: Option<&str>,
    origin: &str,
    host: Option<&str>,
) -> Result<u16, u16> {
    let mut request = format!("ws://{}/_dirac/ws", tabs.addr)
        .into_client_request()
        .unwrap();
    let headers = request.headers_mut();
    headers.insert("origin", origin.parse().unwrap());
    if let Some(cookie) = cookie {
        headers.insert("cookie", cookie.parse().unwrap());
    }
    let host = host.map_or_else(|| tabs.host(), str::to_owned);
    headers.insert("host", host.parse().unwrap());
    match tokio_tungstenite::connect_async(request).await {
        Ok((_, response)) => Ok(response.status().as_u16()),
        Err(tungstenite::Error::Http(response)) => Err(response.status().as_u16()),
        Err(error) => panic!("the socket failed otherwise: {error}"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_a_browser_the_app_let_in_gets_in_and_stays_in() {
    let root = temp("backend");
    let dir = temp("browser");
    let host = Arc::new(DirHost::new(&root, String::from("Dirac test")));
    let backend = Backend::start(host.clone()).await.unwrap();
    let tabs = Tabs::start(&backend, &host, &dir, 0).await;
    let port = tabs.addr.port();
    let name = tabs.server.tabs().unwrap().name().to_owned();
    let client = tabs.client();

    // Not let in: the page says how to open Dirac here, the app gets
    // nothing.
    let page = client
        .get(tabs.url("/"))
        .header("accept", "text/html")
        .send()
        .await
        .unwrap();
    assert_eq!(page.status(), 303);
    assert_eq!(page.headers()["location"], "/_dirac/signin");
    let signin = client.get(tabs.url("/_dirac/signin")).send().await.unwrap();
    assert!(signin.text().await.unwrap().contains("Open in Browser"));
    assert_eq!(
        client
            .get(tabs.url("/assets/app.js"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    // There is no secret to guess.
    let guess = client
        .post(tabs.url("/_dirac/signin"))
        .header("origin", tabs.origin())
        .form(&[("secret", "anything at all")])
        .send()
        .await
        .unwrap();
    assert_eq!(guess.status(), 404);

    // An opening address without its token, or with another, is refused.
    for path in [
        "/_dirac/open",
        "/_dirac/open?token=",
        "/_dirac/open?token=forged",
    ] {
        let refused = client.get(tabs.url(path)).send().await.unwrap();
        assert_eq!(refused.status(), 403, "{path}");
        assert!(cookie_of(&refused).is_none());
    }

    // The app's address lets the browser in, once.
    let tabs_state = tabs.server.tabs().unwrap();
    let token = tabs_state.mint();
    let address = tabs_state.opening_address(&token);
    assert!(address.starts_with(&format!("http://{name}:{port}/")));
    assert!(name.starts_with("dirac-") && name.ends_with(".localhost"));
    let opened = client.get(&address).send().await.unwrap();
    assert_eq!(opened.status(), 303);
    assert_eq!(opened.headers()["location"], "/");
    let cookie = cookie_of(&opened).expect("a session cookie");
    assert!(cookie.starts_with("dirac-desktop="));
    let set = opened.headers()["set-cookie"].to_str().unwrap().to_owned();
    // Kept for the tabs' name alone: no Domain, which would share it.
    assert!(
        set.contains("HttpOnly")
            && set.contains("SameSite=Lax")
            && set.contains("Max-Age=34560000")
            && !set.to_ascii_lowercase().contains("domain")
    );
    let again = client.get(&address).send().await.unwrap();
    assert_eq!(again.status(), 403, "a used token is refused");
    assert!(cookie_of(&again).is_none());

    // With the cookie, the page and the socket.
    let app = client
        .get(tabs.url("/"))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(app.status(), 200);
    let html = app.text().await.unwrap();
    assert!(html.contains(r#"<meta name="dirac-host" content="desktop" />"#));
    assert_eq!(
        socket(&tabs, Some(&cookie), &tabs.origin(), None).await,
        Ok(101)
    );
    // Two tabs at once, beside the app's own window.
    assert_eq!(
        socket(&tabs, Some(&cookie), &tabs.origin(), None).await,
        Ok(101)
    );

    // Element Call's page: its requests and signaling go through the app
    // (the frame script first in it), so that the call service and the SFU
    // never see the tabs' page or its name; its media goes directly.
    let call = client
        .get(tabs.url("/public/element-call/index.html"))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(call.status(), 200);
    // The web client's policy for the frame, and the definition's entry
    // for a desktop tab's calls: through the app.
    let sent = policies(&call);
    assert_eq!(sent.len(), 2, "{sent:?}");
    assert_eq!(sent[0], served_policy(true));
    assert!(
        sent[1].starts_with("connect-src 'self' blob: data: ws"),
        "{sent:?}"
    );
    let page = call.text().await.unwrap();
    assert!(
        page.starts_with(r#"<!doctype html><html><head><meta name="dirac-call-relay" content="{&quot;media&quot;:&quot;direct&quot;,&quot;turn&quot;:null}" /><script src="/_dirac/call-relay.js"></script>"#),
        "{page}"
    );
    let script = client
        .get(tabs.url("/_dirac/call-relay.js"))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(script.status(), 200);

    // A cookie of the same name that another page set (Safari sends one a
    // page of another `.localhost` name set for `Domain=localhost`) does
    // not hide this browser's own, before or after it.
    for tossed in [
        format!("dirac-desktop=not-a-session; {cookie}"),
        format!("{cookie}; dirac-desktop=not-a-session"),
    ] {
        let session = client
            .get(tabs.url("/_dirac/session"))
            .header("cookie", &tossed)
            .send()
            .await
            .unwrap();
        assert_eq!(session.status(), 204, "{tossed}");
    }
    let tossed_only = client
        .get(tabs.url("/_dirac/session"))
        .header("cookie", "dirac-desktop=not-a-session")
        .send()
        .await
        .unwrap();
    assert_eq!(tossed_only.status(), 401);

    // Loopback by address or as `localhost`, whose cookies every port of
    // this machine gets: refused with the cookie, and nothing is set there.
    for host in [
        format!("127.0.0.1:{port}"),
        format!("localhost:{port}"),
        format!("[::1]:{port}"),
    ] {
        let refused = http()
            .get(format!("http://{}/_dirac/session", tabs.addr))
            .header("host", &host)
            .header("cookie", &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(refused.status(), 421, "{host}");
        assert!(cookie_of(&refused).is_none());
        let token = tabs.server.tabs().unwrap().mint();
        let opened = http()
            .get(format!("http://{}/_dirac/open?token={token}", tabs.addr))
            .header("host", &host)
            .send()
            .await
            .unwrap();
        assert_eq!(opened.status(), 421, "{host}");
        assert!(cookie_of(&opened).is_none());
    }

    // Another site's page: refused with this browser's cookie (the browser
    // sends it with a socket a page of any site opens).
    assert_eq!(
        socket(&tabs, Some(&cookie), "http://evil.example", None).await,
        Err(403)
    );
    assert_eq!(
        socket(
            &tabs,
            Some(&cookie),
            &format!("http://localhost:{}", port + 1),
            None
        )
        .await,
        Err(403)
    );
    // A name of another site rebound to 127.0.0.1: refused whatever it carries.
    let rebound = format!("evil.example:{port}");
    let refused = client
        .get(tabs.url("/"))
        .header("host", &rebound)
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status(), 421);
    assert_eq!(
        socket(
            &tabs,
            Some(&cookie),
            &format!("http://{rebound}"),
            Some(&rebound)
        )
        .await,
        Err(421)
    );
    // A request that changes something needs this listener's origin.
    let staged = client
        .post(tabs.url("/_dirac/stage"))
        .header("cookie", &cookie)
        .header("origin", "http://evil.example")
        .body("x")
        .send()
        .await
        .unwrap();
    assert_eq!(staged.status(), 403);
    // No cookie, no socket.
    assert_eq!(socket(&tabs, None, &tabs.origin(), None).await, Err(401));

    // The app quits and starts again on the same port: the browser is
    // still let in, with nothing to press.
    tabs.stop().await;
    assert!(
        client
            .get(format!("http://127.0.0.1:{port}/"))
            .send()
            .await
            .is_err()
    );
    let tabs = Tabs::start(&backend, &host, &dir, port).await;
    assert_eq!(
        tabs.server.tabs().unwrap().name(),
        name,
        "the tabs keep their name"
    );
    let session = client
        .get(tabs.url("/_dirac/session"))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(session.status(), 204);
    assert_eq!(
        socket(&tabs, Some(&cookie), &tabs.origin(), None).await,
        Ok(101)
    );

    // Signing this browser out ends its session.
    let out = client
        .post(tabs.url("/_dirac/signout"))
        .header("cookie", &cookie)
        .header("origin", tabs.origin())
        .send()
        .await
        .unwrap();
    assert_eq!(out.status(), 303);
    let gone = client
        .get(tabs.url("/_dirac/session"))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(gone.status(), 401);

    // Turning the tabs off signs every browser out.
    let token = tabs.server.tabs().unwrap().mint();
    let opened = client
        .get(tabs.server.tabs().unwrap().opening_address(&token))
        .send()
        .await
        .unwrap();
    let cookie = cookie_of(&opened).unwrap();
    tabs.server.auth.sign_out_all();
    let gone = client
        .get(tabs.url("/_dirac/session"))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(gone.status(), 401);
    tabs.stop().await;

    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(root);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_tab_moves_to_https_with_its_session_and_what_it_kept() {
    let root = temp("backend-https");
    let dir = temp("browser-https");
    let host = Arc::new(DirHost::new(&root, String::from("Dirac test")));
    let backend = Backend::start(host.clone()).await.unwrap();
    let tabs = Tabs::start(&backend, &host, &dir, 0).await;
    let port = tabs.addr.port();
    let state = tabs.server.tabs().unwrap();
    let site = https::new_site();
    let name = https::new_name(&site);
    let secure = format!("https://{name}:{port}");
    // A browser that takes the certificate.
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .tls_danger_accept_invalid_certs(true)
        .resolve(state.name(), tabs.addr)
        .resolve(&name, tabs.addr)
        .resolve("dirac-other.localhost", tabs.addr)
        .build()
        .unwrap();

    let opened = client
        .get(state.opening_address(&state.mint()))
        .send()
        .await
        .unwrap();
    let cookie = cookie_of(&opened).unwrap();
    let page = async || {
        client
            .get(tabs.url("/"))
            .header("cookie", &cookie)
            .send()
            .await
            .unwrap()
    };
    let depart = async |body: &'static str, origin: &str| {
        client
            .post(tabs.url("/_dirac/move"))
            .header("cookie", &cookie)
            .header("origin", origin)
            .body(body)
            .send()
            .await
            .unwrap()
    };

    // Without a certificate the system trusts, TLS is not answered, and the
    // page does not ask for it.
    assert!(
        client
            .get(format!("{secure}/_dirac/secure"))
            .send()
            .await
            .is_err()
    );
    assert!(!page().await.text().await.unwrap().contains("tabs.js"));
    assert_eq!(opened.headers()["location"], "/");
    assert_eq!(depart("{}", &tabs.origin()).await.status(), 404);

    let certificate = Certificate::new(&site, https::now() + 86_400, None).unwrap();
    state.offer(Some(Offer::new(name.clone(), &certificate).unwrap()));

    // Over HTTP everything goes on as before; the page now asks, and may.
    let asking = page().await;
    assert_eq!(asking.status(), 200);
    // The app's page is sent the web client's own policy alone, as the web
    // client is (web/page-policy.json): nothing else, so nothing keeps it
    // from what the window loads, HTTPS included.
    assert_eq!(policies(&asking), [served_policy(false)]);
    let html = asking.text().await.unwrap();
    assert!(
        html.contains(&format!(
            r#"<head><script src="/_dirac/tabs.js" data-to="{secure}"></script>"#
        )),
        "{html}"
    );
    // It asks only after the app had its time to have the browser trust the
    // certificate: a browser remembers its no.
    let ready = Arc::new(AtomicBool::new(false));
    state.before_asking(Box::new({
        let ready = ready.clone();
        move || {
            let ready = ready.clone();
            Box::pin(async move {
                tokio::time::sleep(Duration::from_millis(100)).await;
                ready.store(true, Ordering::Relaxed);
            })
        }
    }));
    let script = client
        .get(tabs.url("/_dirac/tabs.js"))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(script.status(), 200);
    assert!(ready.load(Ordering::Relaxed));
    let probe = client
        .get(format!("{secure}/_dirac/secure"))
        .send()
        .await
        .unwrap();
    assert_eq!(probe.status(), 204);
    assert_eq!(probe.version(), reqwest::Version::HTTP_2);

    // An address opened now leads to a page that asks before the app loads,
    // and that keeps asking right after the system came to trust the
    // certificate, which a running browser may not know yet.
    let opened = client
        .get(state.opening_address(&state.mint()))
        .send()
        .await
        .unwrap();
    assert_eq!(opened.headers()["location"], "/_dirac/opening");
    assert!(cookie_of(&opened).is_some());
    let opening = tabs.url("/_dirac/opening");
    assert_eq!(client.get(&opening).send().await.unwrap().status(), 401);
    for kind in ["known", "new"] {
        if kind == "new" {
            state.just_trusted();
        }
        let asking = client.get(&opening).header("cookie", &cookie);
        let asking = asking.send().await.unwrap();
        assert_eq!(asking.status(), 200);
        let policy = format!("{:?}", asking.headers()["content-security-policy"]);
        assert!(
            policy.contains(&format!("script-src 'self'; connect-src 'self' {secure}")),
            "{policy}"
        );
        let html = asking.text().await.unwrap();
        let script = format!(
            r#"<script src="/_dirac/tabs.js" data-to="{secure}" data-opening="{kind}"></script>"#
        );
        assert!(html.contains(&script), "{html}");
    }

    // Only the tabs' own name over HTTPS gets a certificate at all.
    for other in [state.name(), "dirac-other.localhost"] {
        assert!(
            client
                .get(format!("https://{other}:{port}/_dirac/secure"))
                .send()
                .await
                .is_err(),
            "{other}"
        );
    }
    // Nor is that name one of HTTP's.
    let plain = client
        .get(format!("http://{name}:{port}/_dirac/session"))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(plain.status(), 421);

    // Another site's page moves nothing, and neither does nonsense.
    assert_eq!(depart("{}", "http://evil.example").await.status(), 403);
    assert_eq!(depart("[]", &tabs.origin()).await.status(), 400);
    let moved = depart(r#"{"settings":"</script><b>"}"#, &tabs.origin()).await;
    assert_eq!(moved.status(), 200);
    let address = moved.text().await.unwrap();
    assert!(address.starts_with(&format!("{secure}/_dirac/arrive?token=")));

    // The token is for HTTPS, and taken once.
    let path = address.strip_prefix(&secure).unwrap();
    let wrong = client.get(tabs.url(path)).send().await.unwrap();
    assert_eq!(wrong.status(), 404);
    let arrived = client.get(&address).send().await.unwrap();
    assert_eq!(arrived.status(), 200);
    let set = arrived.headers()["set-cookie"].to_str().unwrap().to_owned();
    assert!(
        set.starts_with("__Host-dirac-desktop=") && set.contains("; Secure"),
        "{set}"
    );
    let secure_cookie = cookie_of(&arrived).unwrap();
    let html = arrived.text().await.unwrap();
    assert!(
        html.contains(r#"{"settings":"\u003c/script>\u003cb>"}"#),
        "{html}"
    );
    let again = client.get(&address).send().await.unwrap();
    assert_eq!(again.status(), 303);
    assert!(cookie_of(&again).is_none());

    // It is let in, with the app's page, which asks no more.
    let app = client
        .get(format!("{secure}/"))
        .header("cookie", &secure_cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(app.status(), 200);
    assert_eq!(policies(&app), [served_policy(false)]);
    assert!(!app.text().await.unwrap().contains("tabs.js"));
    for (origin, status) in [("http://evil.example", 403), (secure.as_str(), 303)] {
        let out = client
            .post(format!("{secure}/_dirac/signout"))
            .header("cookie", &secure_cookie)
            .header("origin", origin)
            .send()
            .await
            .unwrap();
        assert_eq!(out.status(), status, "{origin}");
    }
    assert_eq!(
        page().await.status(),
        401,
        "a browser signs out as one, over either"
    );

    tabs.stop().await;
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(root);
    let _ = std::fs::remove_dir_all(dir);
}

/// A browser that moves to HTTPS has a session of its own there. The one it
/// had over HTTP stays as long as a tab over HTTP uses it, and signing out
/// anywhere signs the browser out.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_browser_has_a_session_of_its_own_over_https() {
    let root = temp("backend-own");
    let dir = temp("browser-own");
    let host = Arc::new(DirHost::new(&root, String::from("Dirac test")));
    let backend = Backend::start(host.clone()).await.unwrap();
    let mut tabs = Tabs::start(&backend, &host, &dir, 0).await;
    let port = tabs.addr.port();
    let site = https::new_site();
    let name = https::new_name(&site);
    let secure = format!("https://{name}:{port}");
    let certificate = Certificate::new(&site, https::now() + 86_400, None).unwrap();
    let offer = Offer::new(name.clone(), &certificate).unwrap();
    tabs.server.tabs().unwrap().offer(Some(offer.clone()));
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .tls_danger_accept_invalid_certs(true)
        .resolve(tabs.server.tabs().unwrap().name(), tabs.addr)
        .resolve(&name, tabs.addr)
        .build()
        .unwrap();
    let get = async |url: String, cookie: &str| {
        client
            .get(url)
            .header("cookie", cookie)
            .header("accept", "text/html")
            .send()
            .await
            .unwrap()
    };
    let stands = async |origin: &str, cookie: &str| {
        let answer = get(format!("{origin}/_dirac/session"), cookie).await;
        answer.status() == 204
    };
    let open = async |tabs: &Tabs, cookie: &str| {
        let state = tabs.server.tabs().unwrap();
        let opened = get(state.opening_address(&state.mint()), cookie).await;
        assert_eq!(opened.status(), 303);
        cookie_of(&opened).unwrap()
    };
    let go = async |tabs: &Tabs, cookie: &str| {
        let address = client
            .post(tabs.url("/_dirac/move"))
            .header("cookie", cookie)
            .header("origin", tabs.origin())
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(address.status(), 200);
        get(address.text().await.unwrap(), "").await
    };
    let value = |cookie: &str| cookie.split_once('=').unwrap().1.to_owned();
    let plain = tabs.origin();

    let http = open(&tabs, "").await;
    let first = cookie_of(&go(&tabs, &http).await).unwrap();
    assert_ne!(value(&first), value(&http));
    assert!(stands(&secure, &first).await);

    // Another tab over HTTP goes on as it was, also once the app started
    // again, and an address opened anew keeps the browser's session.
    let mut request = format!("ws://{}/_dirac/ws", tabs.addr)
        .into_client_request()
        .unwrap();
    for (header, value) in [("host", tabs.host()), ("origin", plain.clone())] {
        request.headers_mut().insert(header, value.parse().unwrap());
    }
    request
        .headers_mut()
        .insert("cookie", http.parse().unwrap());
    let (mut other, _) = tokio_tungstenite::connect_async(request.clone())
        .await
        .unwrap();
    tabs.server.end_left_sessions(Duration::ZERO);
    assert!(stands(&plain, &http).await);
    assert_eq!(value(&open(&tabs, &http).await), value(&http));
    tabs.stop().await;
    tabs = Tabs::start(&backend, &host, &dir, port).await;
    tabs.server.tabs().unwrap().offer(Some(offer.clone()));
    let _ = other.close(None).await;
    let (other, _) = tokio_tungstenite::connect_async(request.clone())
        .await
        .unwrap();
    assert!(stands(&secure, &first).await);
    tabs.server.end_left_sessions(Duration::ZERO);
    assert!(stands(&plain, &http).await);

    // Once it is closed, the session over HTTP ends; not before its time.
    drop(other);
    tabs.server.end_left_sessions(Duration::from_secs(60));
    assert!(stands(&plain, &http).await);
    for _ in 0..100 {
        tabs.server.end_left_sessions(Duration::ZERO);
        if !stands(&plain, &http).await {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(!stands(&plain, &http).await);
    assert!(stands(&secure, &first).await);
    // A bookmark of the address over HTTP leads to the one over HTTPS.
    let page = get(tabs.url("/"), &http).await;
    assert_eq!(page.headers()["location"], "/_dirac/signin");
    let page = get(tabs.url("/_dirac/signin"), &http).await;
    let policy = policies(&page).concat();
    assert!(
        policy.contains(&format!("connect-src {secure}")),
        "{policy}"
    );
    let page = page.text().await.unwrap();
    assert!(page.contains("Open in Browser"), "{page}");
    assert!(page.contains(&format!("data-to=\"{secure}\"")), "{page}");
    let page = get(format!("{secure}/_dirac/signin"), "").await;
    assert!(!page.text().await.unwrap().contains("<script"));

    // A tab counts from the moment its browser has its socket.
    for _ in 0..40 {
        let http = open(&tabs, "").await;
        let own = cookie_of(&go(&tabs, &http).await).unwrap();
        assert!(stands(&secure, &own).await);
        let mut request = request.clone();
        let cookie = http.parse().unwrap();
        request.headers_mut().insert("cookie", cookie);
        let (_open, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        tabs.server.end_left_sessions(Duration::ZERO);
        assert!(stands(&plain, &http).await);
    }

    // Signing out ends every session of the browser, and no other's.
    let stranger = open(&tabs, "").await;
    for over_https in [true, false] {
        let http = open(&tabs, "").await;
        let one = cookie_of(&go(&tabs, &http).await).unwrap();
        let two = cookie_of(&go(&tabs, &http).await).unwrap();
        // A tab on its way when the browser signs out does not arrive.
        let state = tabs.server.tabs().unwrap();
        let late = state.depart(value(&http), "{}".to_owned()).unwrap();
        let (origin, cookie) = if over_https {
            (&secure, &two)
        } else {
            (&plain, &http)
        };
        let out = client
            .post(format!("{origin}/_dirac/signout"))
            .header("cookie", cookie)
            .header("origin", origin)
            .send()
            .await
            .unwrap();
        assert_eq!(out.status(), 303);
        assert!(!stands(&secure, &one).await && !stands(&secure, &two).await);
        assert!(!stands(&plain, &http).await);
        assert!(cookie_of(&get(late, "").await).is_none());
    }
    assert!(stands(&plain, &stranger).await && stands(&secure, &first).await);

    // A browser that came to HTTPS with its session over HTTP, as in earlier
    // versions, gets its own with the next page.
    let http = open(&tabs, "").await;
    let shared = format!("__Host-dirac-desktop={}", value(&http));
    let page = get(format!("{secure}/"), &shared).await;
    assert_eq!(page.status(), 200);
    let own = cookie_of(&page).unwrap();
    assert_ne!(own, shared);
    assert!(cookie_of(&get(format!("{secure}/"), &own).await).is_none());
    tabs.server.end_left_sessions(Duration::ZERO);
    assert!(stands(&secure, &own).await && !stands(&secure, &shared).await);

    // Signing out over HTTP reaches a session over HTTPS that no tab used
    // since the app started, also if the app starts again after that.
    let http = open(&tabs, "").await;
    let unused = cookie_of(&go(&tabs, &http).await).unwrap();
    tabs.stop().await;
    tabs = Tabs::start(&backend, &host, &dir, port).await;
    tabs.server.tabs().unwrap().offer(Some(offer.clone()));
    let out = client
        .post(tabs.url("/_dirac/signout"))
        .header("cookie", &http)
        .header("origin", &plain)
        .send()
        .await
        .unwrap();
    assert_eq!(out.status(), 303);
    tabs.stop().await;
    tabs = Tabs::start(&backend, &host, &dir, port).await;
    tabs.server.tabs().unwrap().offer(Some(offer));
    let page = get(format!("{secure}/"), &unused).await;
    assert_eq!(page.headers()["location"], "/_dirac/signin");
    assert!(!tabs.server.auth.check(value(&unused).as_str()));
    assert!(stands(&secure, &own).await);

    tabs.stop().await;
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(root);
    let _ = std::fs::remove_dir_all(dir);
}
