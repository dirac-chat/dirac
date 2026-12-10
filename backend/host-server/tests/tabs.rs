//! The desktop app's browser tabs, served by this crate on the app's own
//! backend: who gets in, and who does not. No homeserver is needed.

use std::{net::SocketAddr, path::PathBuf, sync::Arc};

use dirac_core::{Backend, host::native::DirHost};
use dirac_host_server::{Server, serve_tabs, web::Assets};
use tokio_tungstenite::tungstenite::{self, client::IntoClientRequest};

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "dirac-tabs-test-{name}-{}",
        dirac_core::util::random_id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn assets() -> Assets {
    Arc::new(|path: &str| match path {
        "index.html" => Some(
            b"<!doctype html><html><head><title>Dirac</title></head><body>app</body></html>"
                .to_vec(),
        ),
        "assets/app.js" => Some(b"console.log(1)".to_vec()),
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

    fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.addr)
    }

    fn origin(&self) -> String {
        format!("http://{}", self.addr)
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
    if let Some(host) = host {
        headers.insert("host", host.parse().unwrap());
    }
    match tokio_tungstenite::connect_async(request).await {
        Ok((_, response)) => Ok(response.status().as_u16()),
        Err(tungstenite::Error::Http(response)) => Err(response.status().as_u16()),
        Err(error) => panic!("the socket failed otherwise: {error}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn only_a_browser_the_app_let_in_gets_in_and_stays_in() {
    let root = temp("backend");
    let dir = temp("browser");
    let host = Arc::new(DirHost::new(&root, String::from("Dirac test")));
    let backend = Backend::start(host.clone()).await.unwrap();
    let tabs = Tabs::start(&backend, &host, &dir, 0).await;
    let port = tabs.addr.port();
    let client = http();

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
    assert!(address.starts_with(&format!("http://127.0.0.1:{port}/")));
    let opened = client.get(&address).send().await.unwrap();
    assert_eq!(opened.status(), 303);
    assert_eq!(opened.headers()["location"], "/");
    let cookie = cookie_of(&opened).expect("a session cookie");
    assert!(cookie.starts_with(&format!("dirac-desktop-{port}=")));
    let set = opened.headers()["set-cookie"].to_str().unwrap().to_owned();
    assert!(
        set.contains("HttpOnly")
            && set.contains("SameSite=Lax")
            && set.contains("Max-Age=34560000")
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
