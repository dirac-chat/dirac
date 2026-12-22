//! The server driven as browser tabs drive it: over HTTP and its socket,
//! against a real homeserver. Like the backend's own live tests, these run
//! only when `DIRAC_TEST_HOMESERVER` and `DIRAC_TEST_ACCOUNTS` are set (see
//! `backend/README.md`); without them they check what needs no homeserver.

use std::{collections::HashMap, net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};

use dirac_core::protocol::{Down, KeyedOp, ListOp, PROTOCOL_VERSION};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream,
    tungstenite::{Message, client::IntoClientRequest},
};

const PATIENCE: Duration = Duration::from_secs(90);
const SECRET: &str = "a secret for the server's live tests";

#[derive(Clone, Deserialize)]
struct TestAccount {
    user: String,
    password: String,
}

fn live() -> Option<(String, Vec<TestAccount>)> {
    let homeserver = std::env::var("DIRAC_TEST_HOMESERVER").ok()?;
    let accounts = std::env::var("DIRAC_TEST_ACCOUNTS").ok()?;
    Some((
        homeserver,
        serde_json::from_str(&accounts).expect("a JSON array of accounts"),
    ))
}

fn data_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "dirac-server-test-{name}-{}",
        dirac_core::util::random_id()
    ));
    std::fs::create_dir_all(dir.join("web/res/svg")).unwrap();
    std::fs::write(
        dir.join("web/index.html"),
        "<!doctype html><html><head><title>Dirac</title></head><body></body></html>",
    )
    .unwrap();
    std::fs::write(dir.join("secret"), SECRET).unwrap();
    dir
}

/// A server started from the built binary on `dir`, until it is stopped.
/// A process of its own, as in use: a restart is a new process, which the
/// stores' lock requires (an in-process server keeps holding it).
struct Running {
    child: Option<std::process::Child>,
    addr: SocketAddr,
}

impl Running {
    async fn start(dir: &std::path::Path) -> Self {
        Self::start_keyed(dir, None).await
    }

    /// The server's command on `dir`, listening at `addr`, with the store
    /// key in `key` if given.
    fn command(
        dir: &std::path::Path,
        addr: SocketAddr,
        key: Option<&std::path::Path>,
    ) -> std::process::Command {
        Self::command_with(dir, addr, key, None)
    }

    /// The server's command, with the accounts' idle time in `idle_after`
    /// if given.
    fn command_with(
        dir: &std::path::Path,
        addr: SocketAddr,
        key: Option<&std::path::Path>,
        idle_after: Option<Duration>,
    ) -> std::process::Command {
        let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_dirac-server"));
        if let Some(idle_after) = idle_after {
            command.env(
                "DIRAC_TEST_IDLE_AFTER_SECS",
                idle_after.as_secs().to_string(),
            );
        }
        if let Some(key) = key {
            command.env("DIRAC_SERVER_STORE_KEY_FILE", key);
        }
        command
            .env("DIRAC_SERVER_LISTEN", addr.to_string())
            .env("DIRAC_SERVER_DATA", dir.join("data"))
            .env("DIRAC_SERVER_WEB", dir.join("web"))
            .env("DIRAC_SERVER_SECRET_FILE", dir.join("secret"))
            .env("DIRAC_SERVER_TRUSTED_PROXIES", "127.0.0.1")
            .env("DIRAC_SERVER_DEVICE_NAME", "Dirac server test")
            // Calls go through the server by default: its relay on a port
            // of its own, so that servers run side by side.
            .env("DIRAC_SERVER_TURN_LISTEN", "127.0.0.1:0")
            .env(
                "RUST_LOG",
                std::env::var("RUST_LOG").unwrap_or_else(|_| "warn".to_owned()),
            );
        command
    }

    /// What the server says as it refuses to start on `dir` with `key`.
    fn refused(dir: &std::path::Path, key: Option<&std::path::Path>) -> String {
        let addr = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap();
        let output = Self::command(dir, addr, key)
            .output()
            .expect("the server runs");
        assert!(!output.status.success(), "the server started");
        format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )
    }

    async fn start_keyed(dir: &std::path::Path, key: Option<&std::path::Path>) -> Self {
        Self::start_with(dir, key, None).await
    }

    async fn start_with(
        dir: &std::path::Path,
        key: Option<&std::path::Path>,
        idle_after: Option<Duration>,
    ) -> Self {
        // A free port, for the moment between finding and taking it.
        let addr = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap();
        let child = Self::command_with(dir, addr, key, idle_after)
            .spawn()
            .expect("the server starts");
        let mut running = Self {
            child: Some(child),
            addr,
        };
        let deadline = tokio::time::Instant::now() + PATIENCE;
        loop {
            if let Ok(answer) = http().get(running.url("/_dirac/health")).send().await
                && answer.status() == 200
            {
                break;
            }
            if let Some(status) = running.child.as_mut().unwrap().try_wait().unwrap() {
                panic!("the server stopped as it started: {status}");
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "the server did not answer in time"
            );
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        running
    }

    fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.addr)
    }

    fn origin(&self) -> String {
        format!("http://{}", self.addr)
    }

    /// Stops the server as a container stop does, and waits for its end.
    async fn stop(mut self) {
        let mut child = self.child.take().unwrap();
        let term = std::process::Command::new("kill")
            .args(["-TERM", &child.id().to_string()])
            .status()
            .unwrap();
        assert!(term.success());
        let status =
            tokio::time::timeout(PATIENCE, tokio::task::spawn_blocking(move || child.wait()))
                .await
                .expect("the server stops in time")
                .unwrap()
                .unwrap();
        assert!(status.success(), "the server stopped with {status}");
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap()
}

/// Signs in to the server and returns the cookie to send.
async fn sign_in(running: &Running) -> String {
    let answer = http()
        .post(running.url("/_dirac/signin"))
        .header("origin", running.origin())
        .form(&[("secret", SECRET)])
        .send()
        .await
        .unwrap();
    assert_eq!(answer.status(), 303, "the right secret signs in");
    let cookie = answer.headers()["set-cookie"].to_str().unwrap().to_owned();
    cookie.split(';').next().unwrap().to_owned()
}

#[derive(Default)]
struct Sub {
    list: Vec<Value>,
    keyed: HashMap<String, Value>,
    value: Value,
    snapshots: u32,
    next_seq: u32,
    key: Option<&'static str>,
    ended: Option<Value>,
}

/// A tab: a socket to the server, and what it was told.
struct Tab {
    ws: WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>,
    next_id: u32,
    results: HashMap<u32, Result<Value, Value>>,
    subs: HashMap<u32, Sub>,
    /// The stream a `wait` watches, whose state a timeout reports.
    watched: Option<u32>,
}

impl Tab {
    async fn open(running: &Running, cookie: &str) -> Self {
        let mut request = format!("ws://{}/_dirac/ws", running.addr)
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("cookie", cookie.parse().unwrap());
        request
            .headers_mut()
            .insert("origin", running.origin().parse().unwrap());
        let (ws, _) = tokio_tungstenite::connect_async(request)
            .await
            .expect("a signed-in page opens the socket");
        Self {
            ws,
            next_id: 0,
            results: HashMap::new(),
            subs: HashMap::new(),
            watched: None,
        }
    }

    async fn send(&mut self, up: Value) {
        self.ws
            .send(Message::Text(up.to_string().into()))
            .await
            .unwrap();
    }

    fn apply(&mut self, down: Down) {
        let down = serde_json::to_value(down).unwrap();
        match down["t"].as_str().unwrap() {
            "res" => {
                let id = down["id"].as_u64().unwrap() as u32;
                let result = if down["ok"] == true {
                    Ok(down.get("result").cloned().unwrap_or(Value::Null))
                } else {
                    Err(down["error"].clone())
                };
                self.results.insert(id, result);
            }
            "snap" | "diff" => {
                let id = down["sub"].as_u64().unwrap() as u32;
                let Some(sub) = self.subs.get_mut(&id) else {
                    return;
                };
                assert_eq!(
                    down["seq"].as_u64().unwrap() as u32,
                    sub.next_seq,
                    "a stream skipped a message"
                );
                sub.next_seq += 1;
                if down["t"] == "snap" {
                    sub.snapshots += 1;
                    match sub.key {
                        Some(key) => {
                            sub.keyed = down["data"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .map(|item| (item[key].as_str().unwrap().to_owned(), item.clone()))
                                .collect();
                        }
                        None if down["data"].is_array() => {
                            sub.list = down["data"].as_array().unwrap().clone();
                        }
                        None => sub.value = down["data"].clone(),
                    }
                } else {
                    for op in down["ops"].as_array().unwrap() {
                        match sub.key {
                            Some(key) => match serde_json::from_value::<KeyedOp<Value>>(op.clone())
                                .unwrap()
                            {
                                KeyedOp::Upsert { value } => {
                                    sub.keyed
                                        .insert(value[key].as_str().unwrap().to_owned(), value);
                                }
                                KeyedOp::Remove { key } => {
                                    sub.keyed.remove(&key);
                                }
                            },
                            None => serde_json::from_value::<ListOp<Value>>(op.clone())
                                .unwrap()
                                .apply(&mut sub.list),
                        }
                    }
                }
            }
            "end" => {
                let id = down["sub"].as_u64().unwrap() as u32;
                if let Some(sub) = self.subs.get_mut(&id) {
                    sub.ended = Some(down["error"].clone());
                }
            }
            _ => {}
        }
    }

    /// Takes in frames until `done` says so.
    async fn until<T>(&mut self, what: &str, mut done: impl FnMut(&mut Self) -> Option<T>) -> T {
        let deadline = tokio::time::Instant::now() + PATIENCE;
        loop {
            if let Some(value) = done(self) {
                return value;
            }
            let frame = tokio::time::timeout_at(deadline, self.ws.next())
                .await
                .unwrap_or_else(|_| {
                    let state = self.watched.and_then(|id| self.subs.get(&id)).map(|sub| {
                        format!(
                            "; the stream last said: {} {} {}",
                            serde_json::to_string(&sub.keyed).unwrap(),
                            serde_json::to_string(&sub.list).unwrap(),
                            sub.value
                        )
                    });
                    panic!("timed out waiting for: {what}{}", state.unwrap_or_default())
                })
                .unwrap_or_else(|| panic!("the socket closed while waiting for: {what}"))
                .unwrap();
            if let Message::Text(text) = frame {
                if text.as_str() == "pong" {
                    continue;
                }
                let batch: Vec<Down> = serde_json::from_str(text.as_str()).unwrap();
                for down in batch {
                    self.apply(down);
                }
            }
        }
    }

    async fn try_request(
        &mut self,
        account: Option<&str>,
        method: &str,
        params: Value,
    ) -> Result<Value, Value> {
        self.next_id += 1;
        let id = self.next_id;
        let mut up = json!({ "t": "req", "id": id, "method": method, "params": params });
        if let Some(account) = account {
            up["account"] = json!(account);
        }
        self.send(up).await;
        self.until(method, |tab| tab.results.remove(&id)).await
    }

    async fn request(&mut self, account: Option<&str>, method: &str, params: Value) -> Value {
        match self.try_request(account, method, params).await {
            Ok(result) => result,
            Err(error) => panic!("{method} failed: {error}"),
        }
    }

    async fn subscribe(
        &mut self,
        account: Option<&str>,
        stream: &str,
        params: Value,
        key: Option<&'static str>,
    ) -> u32 {
        self.next_id += 1;
        let id = self.next_id;
        self.subs.insert(
            id,
            Sub {
                key,
                ..Default::default()
            },
        );
        let mut up = json!({ "t": "sub", "id": id, "stream": stream, "params": params });
        if let Some(account) = account {
            up["account"] = json!(account);
        }
        self.send(up).await;
        self.until(stream, |tab| {
            let sub = &tab.subs[&id];
            if let Some(error) = &sub.ended {
                panic!("{stream} ended: {error}");
            }
            (sub.snapshots > 0).then_some(())
        })
        .await;
        id
    }

    async fn wait<T>(&mut self, id: u32, what: &str, check: impl Fn(&Sub) -> Option<T>) -> T {
        self.watched = Some(id);
        let found = self.until(what, |tab| check(&tab.subs[&id])).await;
        self.watched = None;
        found
    }
}

async fn login(tab: &mut Tab, homeserver: &str, account: &TestAccount) -> String {
    let pending = tab.request(None, "accounts.beginLogin", json!({})).await["account"]
        .as_str()
        .unwrap()
        .to_owned();
    let deadline = tokio::time::Instant::now() + PATIENCE;
    loop {
        match tab
            .try_request(
                Some(&pending),
                "auth.discover",
                json!({ "server": homeserver }),
            )
            .await
        {
            Ok(_) => break,
            Err(error)
                if error["matrix"]["errcode"] == "M_LIMIT_EXCEEDED"
                    && tokio::time::Instant::now() < deadline =>
            {
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
            Err(error) => panic!("auth.discover failed: {error}"),
        }
    }
    tab.request(
        Some(&pending),
        "auth.loginPassword",
        json!({ "server": homeserver, "user": account.user, "password": account.password }),
    )
    .await["account"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn bodies(list: &[Value]) -> Vec<String> {
    list.iter()
        .filter(|item| item["kind"] == "event" && item["body"]["t"] == "message")
        .filter_map(|item| item["body"]["content"]["body"].as_str().map(str::to_owned))
        .collect()
}

fn live_timeline(room_id: &str) -> Value {
    json!({ "roomId": room_id, "focus": { "t": "live" }, "showHidden": false })
}

/// What needs no homeserver: sign-in, the guard, the page, and the socket's
/// handshake.
#[tokio::test(flavor = "multi_thread")]
async fn only_a_signed_in_page_of_the_server_gets_in() {
    let dir = data_dir("guard");
    let running = Running::start(&dir).await;
    let client = http();

    // Health needs nothing.
    let health = client
        .get(running.url("/_dirac/health"))
        .send()
        .await
        .unwrap();
    assert_eq!(health.status(), 200);
    // The app's page sends a browser to sign in; anything else is refused.
    let page = client
        .get(running.url("/"))
        .header("accept", "text/html")
        .send()
        .await
        .unwrap();
    assert_eq!(page.status(), 303);
    assert_eq!(page.headers()["location"], "/_dirac/signin");
    for path in [
        "/_dirac/session",
        "/_dirac/media/%40a%3Ab/download/b/c",
        "/assets/index.js",
    ] {
        let refused = client.get(running.url(path)).send().await.unwrap();
        assert_eq!(refused.status(), 401, "{path}");
    }
    let signin = client
        .get(running.url("/_dirac/signin"))
        .send()
        .await
        .unwrap();
    assert_eq!(signin.status(), 200);
    let csp = signin.headers()["content-security-policy"]
        .to_str()
        .unwrap()
        .to_owned();
    assert!(csp.contains("default-src 'none'"));
    assert!(!signin.text().await.unwrap().contains(SECRET));

    // A wrong secret, and a right one from another site, sign nobody in.
    let wrong = client
        .post(running.url("/_dirac/signin"))
        .header("origin", running.origin())
        .form(&[("secret", "not it")])
        .send()
        .await
        .unwrap();
    assert_eq!(wrong.status(), 401);
    assert!(wrong.headers().get("set-cookie").is_none());
    let elsewhere = client
        .post(running.url("/_dirac/signin"))
        .header("origin", "https://elsewhere.example")
        .form(&[("secret", SECRET)])
        .send()
        .await
        .unwrap();
    assert_eq!(elsewhere.status(), 403);

    let cookie = sign_in(&running).await;
    let session = client
        .get(running.url("/_dirac/session"))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(session.status(), 204);
    let page = client
        .get(running.url("/@someone:example.org/home/"))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(page.status(), 200);
    assert!(
        page.text()
            .await
            .unwrap()
            .contains(r#"<meta name="dirac-host" content="server" />"#)
    );

    // A socket from another site's page is refused, signed in or not.
    let mut request = format!("ws://{}/_dirac/ws", running.addr)
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("cookie", cookie.parse().unwrap());
    request
        .headers_mut()
        .insert("origin", "https://elsewhere.example".parse().unwrap());
    assert!(tokio_tungstenite::connect_async(request).await.is_err());

    // Over plain HTTP from another machine (here: a proxy that says so)
    // nothing is served but health.
    let plain = client
        .get(running.url("/_dirac/signin"))
        .header("x-forwarded-proto", "http")
        .header("x-forwarded-for", "192.0.2.10")
        .send()
        .await
        .unwrap();
    assert_eq!(plain.status(), 403);

    // The socket speaks the protocol: the handshake names this host.
    let mut tab = Tab::open(&running, &cookie).await;
    let hello = tab
        .request(
            None,
            "app.hello",
            json!({ "protocolVersion": PROTOCOL_VERSION }),
        )
        .await;
    assert_eq!(hello["host"], "bouncer");
    assert_eq!(hello["capabilities"], json!(["mediaCache"]));
    let older = tab
        .try_request(None, "app.hello", json!({ "protocolVersion": 1 }))
        .await
        .expect_err("another version of the protocol is refused");
    assert_eq!(older["code"], "unsupported");
    tab.ws.send(Message::Text("ping".into())).await.unwrap();
    let pong = tokio::time::timeout(PATIENCE, tab.ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(pong, Message::Text("pong".into()));

    // Signing out ends the session.
    let out = client
        .post(running.url("/_dirac/signout"))
        .header("cookie", &cookie)
        .header("origin", running.origin())
        .send()
        .await
        .unwrap();
    assert_eq!(out.status(), 303);
    let gone = client
        .get(running.url("/_dirac/session"))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(gone.status(), 401);
    // and closes the session's open sockets.
    let closed = tokio::time::timeout(PATIENCE, async {
        loop {
            match tab.ws.next().await {
                None | Some(Err(_)) | Some(Ok(Message::Close(_))) => break,
                Some(Ok(_)) => {}
            }
        }
    })
    .await;
    assert!(
        closed.is_ok(),
        "the tab's socket stayed open after sign-out"
    );

    running.stop().await;
    let _ = std::fs::remove_dir_all(dir);
}

/// Two tabs on one account, files in and out over HTTP, and a restart of
/// the server that keeps the account, the session and what was said.
#[tokio::test(flavor = "multi_thread")]
async fn tabs_share_one_backend_that_outlives_them() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let account = &accounts[6];
    let dir = data_dir("tabs");
    // Everything kept is encrypted with a store key, from outside the data.
    let key = dir.join("store-key");
    dirac_host_server::store_key::make(&key).unwrap();
    let running = Running::start_keyed(&dir, Some(&key)).await;
    let cookie = sign_in(&running).await;
    let mut first = Tab::open(&running, &cookie).await;
    first
        .request(
            None,
            "app.hello",
            json!({ "protocolVersion": PROTOCOL_VERSION }),
        )
        .await;
    let me = login(&mut first, &homeserver, account).await;
    let accounts_sub = first
        .subscribe(None, "accounts", json!({}), Some("account"))
        .await;
    first
        .wait(accounts_sub, "the account ready", |s| {
            (s.keyed.get(&me)?["phase"] == "ready").then_some(())
        })
        .await;
    let rooms = first
        .subscribe(Some(&me), "rooms", json!({}), Some("roomId"))
        .await;
    let room_id = first
        .request(
            Some(&me),
            "room.create",
            json!({ "request": { "name": "Server tabs" } }),
        )
        .await["roomId"]
        .as_str()
        .unwrap()
        .to_owned();
    // Open only once the room has come in by sync, as the app does.
    first
        .wait(rooms, "the new room in the list", |s| {
            s.keyed.contains_key(&room_id).then_some(())
        })
        .await;

    // A second tab, attached to the same backend, sees what the first sends.
    let mut second = Tab::open(&running, &cookie).await;
    let timeline = second
        .subscribe(Some(&me), "timeline", live_timeline(&room_id), None)
        .await;
    first
        .request(
            Some(&me),
            "timeline.send",
            json!({ "roomId": room_id, "focus": { "t": "live" }, "showHidden": false,
                    "content": { "msgtype": "m.text", "body": "said in the first tab" } }),
        )
        .await;
    second
        .wait(timeline, "the first tab's message", |s| {
            bodies(&s.list)
                .iter()
                .any(|b| b == "said in the first tab")
                .then_some(())
        })
        .await;

    // A file goes in over HTTP, in two parts, and comes back out by URL.
    let client = http();
    let content: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
    let first_part = client
        .post(running.url("/_dirac/stage"))
        .header("cookie", &cookie)
        .header("origin", running.origin())
        .header("dirac-stage-more", "1")
        .body(content[..100_000].to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(first_part.status(), 200);
    let id = first_part.json::<Value>().await.unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let last_part = client
        .post(running.url("/_dirac/stage"))
        .header("cookie", &cookie)
        .header("origin", running.origin())
        .header("dirac-stage-id", &id)
        .body(content[100_000..].to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(last_part.status(), 200);
    let uploaded = first
        .request(
            Some(&me),
            "media.upload",
            json!({ "file": { "id": id }, "mimeType": "application/octet-stream" }),
        )
        .await;
    let mxc = uploaded["url"].as_str().unwrap().to_owned();
    let (server_name, media_id) = mxc.trim_start_matches("mxc://").split_once('/').unwrap();
    let media = format!(
        "/_dirac/media/{}/download/{server_name}/{media_id}",
        percent_encoding::utf8_percent_encode(&me, percent_encoding::NON_ALPHANUMERIC)
    );
    let whole = client
        .get(running.url(&media))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(whole.status(), 200);
    assert_eq!(
        whole.headers()["content-security-policy"],
        "default-src 'none'; sandbox"
    );
    assert_eq!(whole.bytes().await.unwrap().to_vec(), content);
    let range = client
        .get(running.url(&media))
        .header("cookie", &cookie)
        .header("range", "bytes=1000-1999")
        .send()
        .await
        .unwrap();
    assert_eq!(range.status(), 206);
    assert_eq!(range.bytes().await.unwrap().to_vec(), content[1000..2000]);
    let download = client
        .get(running.url(&format!("{media}?download=numbers.bin")))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(download.status(), 200);
    assert!(
        download.headers()["content-disposition"]
            .to_str()
            .unwrap()
            .starts_with("attachment")
    );
    assert_eq!(download.bytes().await.unwrap().to_vec(), content);
    // Started first, for the page to say why when it cannot be had, then
    // taken by the browser.
    let get = async |address: &str| {
        client
            .get(running.url(address))
            .header("cookie", &cookie)
            .send()
            .await
            .unwrap()
    };
    let prepared = get(&format!("{media}?download=file&prepare=one")).await;
    assert_eq!(prepared.status(), 204);
    let taken = get(&format!("{media}?download=numbers.bin&prepared=one")).await;
    assert_eq!(taken.status(), 200);
    assert_eq!(taken.bytes().await.unwrap().to_vec(), content);
    // Taken once: asked for again, it is started anew.
    let again = get(&format!("{media}?download=numbers.bin&prepared=one")).await;
    assert_eq!(again.bytes().await.unwrap().to_vec(), content);
    let missing = get(&format!(
        "{}/neverUploaded?download=file&prepare=two",
        media.rsplit_once('/').unwrap().0
    ))
    .await;
    assert_eq!(missing.status(), 404);
    assert!(!missing.text().await.unwrap().is_empty());
    // A linked picture only from a public website, over https.
    let private = get("/_dirac/linked?url=http%3A%2F%2F127.0.0.1%2Fa.png&prepare=three").await;
    assert_eq!(private.status(), 400);
    // Without the session, nothing.
    let refused = client.get(running.url(&media)).send().await.unwrap();
    assert_eq!(refused.status(), 401);

    // Both tabs go; the server keeps syncing. A message sent meanwhile from
    // another device is there when a tab comes back after a restart.
    drop(first);
    drop(second);
    let mut elsewhere_dir = dir.clone();
    elsewhere_dir.push("elsewhere");
    let elsewhere = dirac_core::Backend::start(Arc::new(dirac_core::host::native::DirHost::new(
        &elsewhere_dir,
        "elsewhere",
    )))
    .await
    .unwrap();
    // Said while no tab is open, through a second device of the account.
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Down>();
    let conn = elsewhere.connect(Arc::new(move |down| {
        let _ = tx.send(down);
    }));
    let mut asked = 0u32;
    let mut ask = |method: &str, account: Option<&str>, params: Value| {
        asked += 1;
        let mut up = json!({ "t": "req", "id": asked, "method": method, "params": params });
        if let Some(account) = account {
            up["account"] = json!(account);
        }
        elsewhere.handle(&conn, serde_json::from_value(up).unwrap());
        asked
    };
    let mut answer = async |id: u32| -> Result<Value, Value> {
        loop {
            let down = tokio::time::timeout(PATIENCE, rx.recv())
                .await
                .unwrap()
                .unwrap();
            let down = serde_json::to_value(down).unwrap();
            if down["t"] == "res" && down["id"] == id {
                return if down["ok"] == true {
                    Ok(down["result"].clone())
                } else {
                    Err(down["error"].clone())
                };
            }
        }
    };
    let id = ask("accounts.beginLogin", None, json!({}));
    let pending = answer(id).await.unwrap()["account"]
        .as_str()
        .unwrap()
        .to_owned();
    let id = ask(
        "auth.discover",
        Some(&pending),
        json!({ "server": homeserver }),
    );
    answer(id).await.unwrap();
    let id = ask(
        "auth.loginPassword",
        Some(&pending),
        json!({ "server": homeserver, "user": account.user, "password": account.password }),
    );
    answer(id).await.unwrap();
    // Sent once that device has the room from its first sync.
    let deadline = tokio::time::Instant::now() + PATIENCE;
    loop {
        let id = ask(
            "timeline.send",
            Some(&me),
            json!({ "roomId": room_id, "focus": { "t": "live" }, "showHidden": false,
                    "content": { "msgtype": "m.text", "body": "said while no tab was open" } }),
        );
        match answer(id).await {
            Ok(_) => break,
            Err(error) if tokio::time::Instant::now() < deadline => {
                eprintln!("not sent yet: {error}");
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            Err(error) => panic!("the other device could not send: {error}"),
        }
    }

    running.stop().await;
    let running = Running::start_keyed(&dir, Some(&key)).await;
    let mut back = Tab::open(&running, &cookie).await;
    let accounts_sub = back
        .subscribe(None, "accounts", json!({}), Some("account"))
        .await;
    back.wait(accounts_sub, "the account restored", |s| {
        (s.keyed.get(&me)?["phase"] == "ready").then_some(())
    })
    .await;
    let timeline = back
        .subscribe(Some(&me), "timeline", live_timeline(&room_id), None)
        .await;
    back.wait(timeline, "both messages after the restart", |s| {
        let said = bodies(&s.list);
        (said.iter().any(|b| b == "said in the first tab")
            && said.iter().any(|b| b == "said while no tab was open"))
        .then_some(())
    })
    .await;

    drop(back);
    running.stop().await;
    elsewhere.shutdown().await;

    // Nothing the account said or holds reads in the clear from the data.
    let token = {
        let session = std::fs::read_dir(dir.join("data/backend/values"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| {
                path.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with("session_")
            })
            .expect("a saved session");
        let sealed = std::fs::read(&session).unwrap();
        assert!(dirac_core::store_key::is_sealed(&sealed));
        let key = dirac_host_server::store_key::read(&key).unwrap();
        // A value is sealed under the name of its file.
        let name = session.file_stem().unwrap().to_string_lossy();
        let opened: Value = serde_json::from_slice(&key.open(&name, &sealed).unwrap()).unwrap();
        opened
            .pointer("/auth/access_token")
            .and_then(Value::as_str)
            .expect("the session's access token")
            .to_owned()
    };
    let said: [&[u8]; 3] = [
        b"said in the first tab",
        b"said while no tab was open",
        b"Server tabs",
    ];
    let mut files = vec![dir.join("data")];
    while let Some(path) = files.pop() {
        if path.is_dir() {
            files.extend(std::fs::read_dir(&path).unwrap().map(|e| e.unwrap().path()));
            continue;
        }
        let bytes = std::fs::read(&path).unwrap();
        for text in said.iter().copied().chain([token.as_bytes()]) {
            assert!(
                !bytes.windows(text.len()).any(|w| w == text),
                "{} holds {:?} in the clear",
                path.display(),
                String::from_utf8_lossy(text)
            );
        }
    }

    // Without the key, or with another, the server does not start.
    let none = Running::refused(&dir, None);
    assert!(none.contains("none is given"), "{none}");
    let other = dir.join("other-key");
    dirac_host_server::store_key::make(&other).unwrap();
    let wrong = Running::refused(&dir, Some(&other));
    assert!(wrong.contains("is not the key"), "{wrong}");
    let _ = std::fs::remove_dir_all(dir);
}

/// An uncompressed PNG of `width` × `height` whose pixels follow `seed`.
fn png(width: u32, height: u32, seed: u8) -> Vec<u8> {
    fn crc(bytes: &[u8]) -> u32 {
        let mut c = 0xffff_ffffu32;
        for b in bytes {
            c ^= u32::from(*b);
            for _ in 0..8 {
                c = if c & 1 != 0 {
                    0xedb8_8320 ^ (c >> 1)
                } else {
                    c >> 1
                };
            }
        }
        !c
    }
    fn chunk(out: &mut Vec<u8>, kind: &[u8], data: &[u8]) {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        let mut body = kind.to_vec();
        body.extend_from_slice(data);
        out.extend_from_slice(&body);
        out.extend_from_slice(&crc(&body).to_be_bytes());
    }
    let mut raw = Vec::new();
    for y in 0..height {
        raw.push(0);
        for x in 0..width {
            raw.extend_from_slice(&[(x as u8) ^ seed, (y as u8).wrapping_add(seed), seed]);
        }
    }
    let mut z = vec![0x78, 0x01];
    for (n, block) in raw.chunks(65_535).enumerate() {
        let last = (n + 1) * 65_535 >= raw.len();
        z.push(u8::from(last));
        z.extend_from_slice(&(block.len() as u16).to_le_bytes());
        z.extend_from_slice(&(!(block.len() as u16)).to_le_bytes());
        z.extend_from_slice(block);
    }
    let (mut a, mut b) = (1u32, 0u32);
    for byte in &raw {
        a = (a + u32::from(*byte)) % 65_521;
        b = (b + a) % 65_521;
    }
    z.extend_from_slice(&((b << 16) | a).to_be_bytes());
    let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
    let mut header = Vec::new();
    header.extend_from_slice(&width.to_be_bytes());
    header.extend_from_slice(&height.to_be_bytes());
    header.extend_from_slice(&[8, 2, 0, 0, 0]);
    chunk(&mut out, b"IHDR", &header);
    chunk(&mut out, b"IDAT", &z);
    chunk(&mut out, b"IEND", &[]);
    out
}

/// The pre-fetch's state as the settings page reads it.
async fn prefetch_state(tab: &mut Tab) -> Value {
    tab.request(None, "prefetch.state", json!({})).await
}

/// The server with a store key pre-fetches what others post, keeps it
/// sealed, serves it from there, keeps its settings over a restart, and
/// deletes a room's media when the room is set to Never. Without a key it
/// offers no pre-fetch.
#[tokio::test(flavor = "multi_thread")]
async fn the_server_prefetches_pictures_sealed_with_its_key() {
    // Without a store key: not offered.
    let plain_dir = data_dir("prefetch-plain");
    let plain = Running::start(&plain_dir).await;
    let cookie = sign_in(&plain).await;
    let mut tab = Tab::open(&plain, &cookie).await;
    let hello = tab
        .request(
            None,
            "app.hello",
            json!({ "protocolVersion": PROTOCOL_VERSION }),
        )
        .await;
    assert!(
        !hello["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("mediaPrefetch")),
        "{hello}"
    );
    let refused = tab
        .try_request(None, "prefetch.state", json!({}))
        .await
        .unwrap_err();
    assert_eq!(refused["code"], "unsupported", "{refused}");
    drop(tab);
    plain.stop().await;
    let _ = std::fs::remove_dir_all(plain_dir);

    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("prefetch");
    let key = dir.join("store-key");
    dirac_host_server::store_key::make(&key).unwrap();
    let running = Running::start_keyed(&dir, Some(&key)).await;
    let cookie = sign_in(&running).await;
    let mut tab = Tab::open(&running, &cookie).await;
    let hello = tab
        .request(
            None,
            "app.hello",
            json!({ "protocolVersion": PROTOCOL_VERSION }),
        )
        .await;
    assert!(
        hello["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("mediaPrefetch")),
        "{hello}"
    );
    // Off until it is switched on.
    let state = prefetch_state(&mut tab).await;
    assert_eq!(state["settings"]["enabled"], false, "{state}");
    let mut settings = state["settings"].clone();
    settings["enabled"] = json!(true);
    tab.request(None, "prefetch.setSettings", settings).await;

    // Two accounts of the server: one posts, the other receives.
    let me = login(&mut tab, &homeserver, &accounts[26]).await;
    let sender = login(&mut tab, &homeserver, &accounts[27]).await;
    let accounts_sub = tab
        .subscribe(None, "accounts", json!({}), Some("account"))
        .await;
    tab.wait(accounts_sub, "both accounts ready", |s| {
        (s.keyed.get(&me)?["phase"] == "ready" && s.keyed.get(&sender)?["phase"] == "ready")
            .then_some(())
    })
    .await;
    let rooms = tab
        .subscribe(Some(&me), "rooms", json!({}), Some("roomId"))
        .await;
    let room_id = tab
        .request(
            Some(&sender),
            "room.create",
            json!({ "request": { "name": "Server pre-fetch", "invite": [me] } }),
        )
        .await["roomId"]
        .as_str()
        .unwrap()
        .to_owned();
    tab.wait(rooms, "the invitation", |s| {
        s.keyed.contains_key(&room_id).then_some(())
    })
    .await;
    tab.request(
        Some(&me),
        "room.join",
        json!({ "idOrAlias": room_id, "via": [] }),
    )
    .await;
    tab.wait(rooms, "the room joined", |s| {
        (s.keyed.get(&room_id)?["membership"] == "joined").then_some(())
    })
    .await;

    // The sender posts a picture.
    let picture = png(320, 240, 0x5a);
    let client = http();
    let staged = client
        .post(running.url("/_dirac/stage"))
        .header("cookie", &cookie)
        .header("origin", running.origin())
        .body(picture.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(staged.status(), 200);
    let staged = staged.json::<Value>().await.unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let mxc = tab
        .request(
            Some(&sender),
            "media.upload",
            json!({ "file": { "id": staged }, "mimeType": "image/png" }),
        )
        .await["url"]
        .as_str()
        .unwrap()
        .to_owned();
    tab.request(
        Some(&sender),
        "timeline.send",
        json!({ "roomId": room_id, "focus": { "t": "live" }, "showHidden": false,
                "content": { "msgtype": "m.image", "body": "picture.png", "url": mxc,
                             "info": { "mimetype": "image/png", "w": 320, "h": 240,
                                       "size": picture.len() } } }),
    )
    .await;

    // Fetched for the receiver as it arrives: the homeserver's thumbnail
    // and the picture.
    let deadline = tokio::time::Instant::now() + PATIENCE;
    loop {
        let state = prefetch_state(&mut tab).await;
        if state["pictures"]["items"] == 1 && state["thumbnails"]["items"] == 1 {
            assert!(state["used"].as_u64().unwrap() >= picture.len() as u64);
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "not pre-fetched: {state}"
        );
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    let (server_name, media_id) = mxc.trim_start_matches("mxc://").split_once('/').unwrap();
    let media = format!(
        "/_dirac/media/{}/download/{server_name}/{media_id}",
        percent_encoding::utf8_percent_encode(&me, percent_encoding::NON_ALPHANUMERIC)
    );
    let served = client
        .get(running.url(&media))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(served.status(), 200);
    assert_eq!(served.bytes().await.unwrap().to_vec(), picture);

    // The settings and what was fetched outlive a restart.
    drop(tab);
    running.stop().await;
    let running = Running::start_keyed(&dir, Some(&key)).await;
    let mut tab = Tab::open(&running, &cookie).await;
    let state = prefetch_state(&mut tab).await;
    assert_eq!(state["settings"]["enabled"], true, "{state}");
    assert_eq!(state["pictures"]["items"], 1, "{state}");

    // Never deletes what the room left.
    assert_eq!(
        tab.request(
            Some(&me),
            "prefetch.roomChoice",
            json!({ "roomId": room_id })
        )
        .await,
        "default"
    );
    tab.request(
        Some(&me),
        "prefetch.setRoomChoice",
        json!({ "roomId": room_id, "choice": "never" }),
    )
    .await;
    assert_eq!(
        tab.request(
            Some(&me),
            "prefetch.roomChoice",
            json!({ "roomId": room_id })
        )
        .await,
        "never"
    );
    let state = prefetch_state(&mut tab).await;
    assert_eq!(state["pictures"]["items"], 0, "{state}");
    assert_eq!(state["thumbnails"]["items"], 0, "{state}");
    drop(tab);
    running.stop().await;

    // Nothing of the picture reads in the clear from the data, nor does
    // the pre-fetch's database.
    let row = &picture[picture.len() / 2..picture.len() / 2 + 96];
    let mut files = vec![dir.join("data")];
    let mut databases = 0;
    while let Some(path) = files.pop() {
        if path.is_dir() {
            files.extend(std::fs::read_dir(&path).unwrap().map(|e| e.unwrap().path()));
            continue;
        }
        let bytes = std::fs::read(&path).unwrap();
        assert!(
            !bytes.windows(row.len()).any(|w| w == row),
            "{} holds the picture in the clear",
            path.display()
        );
        if path.file_name().unwrap() == "prefetch.sqlite3" {
            databases += 1;
            assert!(!bytes.starts_with(b"SQLite format 3"), "{}", path.display());
        }
    }
    assert_eq!(databases, 1);
    let _ = std::fs::remove_dir_all(dir);
}

/// Another device of a test account, outside Dirac, that reads the
/// account's presence as the homeserver shows it to others. It tells no
/// presence of its own.
struct Reader {
    homeserver: String,
    token: String,
    user_id: String,
}

impl Reader {
    async fn login(homeserver: &str, account: &TestAccount) -> Self {
        let answer: Value = http()
            .post(format!("{homeserver}/_matrix/client/v3/login"))
            .json(&json!({
                "type": "m.login.password",
                "identifier": { "type": "m.id.user", "user": account.user },
                "password": account.password,
                "initial_device_display_name": "Presence reader",
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        Self {
            homeserver: homeserver.to_owned(),
            token: answer["access_token"].as_str().expect("a token").to_owned(),
            user_id: answer["user_id"].as_str().expect("a user").to_owned(),
        }
    }

    async fn presence(&self) -> Value {
        let user = percent_encoding::utf8_percent_encode(
            &self.user_id,
            percent_encoding::NON_ALPHANUMERIC,
        );
        http()
            .get(format!(
                "{}/_matrix/client/v3/presence/{user}/status",
                self.homeserver
            ))
            .bearer_auth(&self.token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    async fn logout(self) {
        let answer = http()
            .post(format!("{}/_matrix/client/v3/logout", self.homeserver))
            .bearer_auth(&self.token)
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert!(answer.status().is_success(), "{answer:?}");
    }

    /// Waits until the account reads as `wanted`, for up to `within`.
    async fn until(&self, what: &str, wanted: &str, within: Duration) -> Value {
        let deadline = tokio::time::Instant::now() + within;
        loop {
            let now = self.presence().await;
            if now["presence"] == wanted {
                return now;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "{what}: still {now} after {within:?}"
            );
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }
}

/// While the server runs, an account no tab shows is never offline for
/// want of a tab, as Discord keeps a user whose app is closed to the tray:
/// online while in use, idle (`unavailable`) once nobody has used it for
/// the idle time, and still idle long past the time a homeserver keeps a
/// device it does not hear from. A tab opened then shows it idle, as others
/// see it.
#[tokio::test(flavor = "multi_thread")]
async fn an_account_no_tab_shows_stays_idle_not_offline() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let account = &accounts[7];
    let dir = data_dir("idle");
    let idle_after = Duration::from_secs(20);
    let running = Running::start_with(&dir, None, Some(idle_after)).await;
    let cookie = sign_in(&running).await;
    let mut tab = Tab::open(&running, &cookie).await;
    tab.request(
        None,
        "app.hello",
        json!({ "protocolVersion": PROTOCOL_VERSION }),
    )
    .await;
    let me = login(&mut tab, &homeserver, account).await;
    let accounts_sub = tab
        .subscribe(None, "accounts", json!({}), Some("account"))
        .await;
    tab.wait(accounts_sub, "the account ready", |s| {
        (s.keyed.get(&me)?["phase"] == "ready").then_some(())
    })
    .await;
    // Others see the account's presence in a room.
    tab.request(
        Some(&me),
        "room.create",
        json!({ "request": { "name": "Server presence" } }),
    )
    .await;
    let reader = Reader::login(&homeserver, account).await;

    // In use in the tab: online.
    tab.subscribe(Some(&me), "ownPresence", json!({}), None)
        .await;
    tab.request(Some(&me), "presence.inUse", json!({})).await;
    reader
        .until("online in use", "online", Duration::from_secs(60))
        .await;

    // The tab goes; the server runs on, with no tab: idle after the idle
    // time, and still idle well past the time Synapse keeps a device it
    // does not hear from (about half a minute).
    drop(tab);
    // Continuwuity turns idle by itself, five minutes after the last read
    // marker: one state is kept there for all of an account's devices.
    let continuwuity = http()
        .get(format!("{homeserver}/_continuwuity/server_version"))
        .send()
        .await
        .is_ok_and(|answer| answer.status().is_success());
    let more = if continuwuity { 5 * 60 } else { 0 };
    reader
        .until(
            "idle with no tab",
            "unavailable",
            idle_after + Duration::from_secs(60 + more),
        )
        .await;
    tokio::time::sleep(Duration::from_secs(75)).await;
    let now = reader.presence().await;
    assert_eq!(now["presence"], "unavailable", "held idle: {now}");

    // A tab opened again, nobody at it yet, shows the account idle.
    let mut back = Tab::open(&running, &cookie).await;
    back.request(
        None,
        "app.hello",
        json!({ "protocolVersion": PROTOCOL_VERSION }),
    )
    .await;
    let own = back
        .subscribe(Some(&me), "ownPresence", json!({}), None)
        .await;
    back.wait(own, "the account shown idle", |s| {
        (s.value["presence"] == "unavailable").then_some(())
    })
    .await;

    drop(back);
    reader.logout().await;
    running.stop().await;
}

/// An encrypted picture sent without a thumbnail: the server makes one of
/// the pre-fetched file in its thumbnail worker, keeps it sealed in the
/// pool of made thumbnails, and serves it for the event's key at the
/// timeline's size; the homeserver is sent nothing.
#[tokio::test(flavor = "multi_thread")]
async fn the_server_makes_thumbnails_of_encrypted_pictures() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("prefetch-made");
    let key = dir.join("store-key");
    dirac_host_server::store_key::make(&key).unwrap();
    let running = Running::start_keyed(&dir, Some(&key)).await;
    let cookie = sign_in(&running).await;
    let mut tab = Tab::open(&running, &cookie).await;
    let mut settings = prefetch_state(&mut tab).await["settings"].clone();
    settings["enabled"] = json!(true);
    tab.request(None, "prefetch.setSettings", settings).await;

    let me = login(&mut tab, &homeserver, &accounts[28]).await;
    let sender = login(&mut tab, &homeserver, &accounts[29]).await;
    let accounts_sub = tab
        .subscribe(None, "accounts", json!({}), Some("account"))
        .await;
    tab.wait(accounts_sub, "both accounts ready", |s| {
        (s.keyed.get(&me)?["phase"] == "ready" && s.keyed.get(&sender)?["phase"] == "ready")
            .then_some(())
    })
    .await;
    let rooms = tab
        .subscribe(Some(&me), "rooms", json!({}), Some("roomId"))
        .await;
    let room_id = tab
        .request(
            Some(&sender),
            "room.create",
            json!({ "request": { "name": "Made here", "invite": [me],
                    "initial_state": [{ "type": "m.room.encryption", "state_key": "",
                                        "content": { "algorithm": "m.megolm.v1.aes-sha2" } }] } }),
        )
        .await["roomId"]
        .as_str()
        .unwrap()
        .to_owned();
    tab.wait(rooms, "the invitation", |s| {
        s.keyed.contains_key(&room_id).then_some(())
    })
    .await;
    tab.request(
        Some(&me),
        "room.join",
        json!({ "idOrAlias": room_id, "via": [] }),
    )
    .await;
    tab.wait(rooms, "the room joined", |s| {
        (s.keyed.get(&room_id)?["membership"] == "joined").then_some(())
    })
    .await;

    // A picture larger than the timeline's thumbnail, with no thumbnail.
    let picture = png(1200, 900, 0x33);
    let client = http();
    let staged = client
        .post(running.url("/_dirac/stage"))
        .header("cookie", &cookie)
        .header("origin", running.origin())
        .body(picture.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(staged.status(), 200);
    let staged = staged.json::<Value>().await.unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let timeline = tab
        .subscribe(Some(&sender), "timeline", live_timeline(&room_id), None)
        .await;
    tab.request(
        Some(&sender),
        "timeline.sendAttachment",
        json!({ "roomId": room_id, "focus": { "t": "live" }, "showHidden": false,
                "file": { "id": staged }, "filename": "made.png", "mimeType": "image/png",
                "content": { "info": { "w": 1200, "h": 900 } } }),
    )
    .await;
    let (file, item_id, event_id) = tab
        .wait(timeline, "the encrypted picture sent", |s| {
            let item = s.list.iter().find(|item| {
                item["body"]["content"]["body"] == "made.png" && item["eventId"].is_string()
            })?;
            let content = &item["body"]["content"];
            assert!(content["info"]["thumbnail_file"].is_null(), "{content}");
            content["file"]["url"].is_string().then(|| {
                (
                    content["file"].clone(),
                    item["id"].as_str().unwrap().to_owned(),
                    item["eventId"].as_str().unwrap().to_owned(),
                )
            })
        })
        .await;

    // Fetched for the receiver, and a thumbnail made of it.
    let deadline = tokio::time::Instant::now() + PATIENCE;
    let state = loop {
        let state = prefetch_state(&mut tab).await;
        if state["pictures"]["items"] == 1 && state["generated"]["items"] == 1 {
            break state;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "no thumbnail made: {state}"
        );
        tokio::time::sleep(Duration::from_millis(250)).await;
    };
    assert_eq!(state["thumbnails"]["items"], 0, "{state}");
    let made = state["generated"]["bytes"].as_u64().unwrap();
    assert!(made > 0 && made < 200 * 1024, "{state}");

    // Served at the timeline's size, for the event's key.
    let mxc = file["url"].as_str().unwrap();
    let (server_name, media_id) = mxc.trim_start_matches("mxc://").split_once('/').unwrap();
    let account = percent_encoding::utf8_percent_encode(&me, percent_encoding::NON_ALPHANUMERIC);
    let encoded = base64::Engine::encode(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
        serde_json::to_vec(&file).unwrap(),
    );
    let started = std::time::Instant::now();
    let served = client
        .get(running.url(&format!(
            "/_dirac/media/{account}/encrypted/{server_name}/{media_id}?file={encoded}&width=600&height=800"
        )))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(served.status(), 200);
    let body = served.bytes().await.unwrap();
    eprintln!(
        "a thumbnail made here served in {:?}, {} bytes of a {}-byte picture",
        started.elapsed(),
        body.len(),
        picture.len()
    );
    let small = image::load_from_memory(&body).unwrap();
    assert_eq!((small.width(), small.height()), (600, 450));
    // The whole picture is still served without a size.
    let whole = client
        .get(running.url(&format!(
            "/_dirac/media/{account}/encrypted/{server_name}/{media_id}?file={encoded}"
        )))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(whole.bytes().await.unwrap().to_vec(), picture);
    // Another key opens nothing made of it.
    let mut wrong = file.clone();
    wrong["key"]["k"] = json!("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    let wrong = base64::Engine::encode(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
        serde_json::to_vec(&wrong).unwrap(),
    );
    let refused = client
        .get(running.url(&format!(
            "/_dirac/media/{account}/encrypted/{server_name}/{media_id}?file={wrong}&width=600&height=800"
        )))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    if refused.status() == 200 {
        let body = refused.bytes().await.unwrap();
        assert!(
            image::load_from_memory(&body).is_err(),
            "opened with another key"
        );
    }

    // Deleted: every address of the picture is gone at once, from memory,
    // the pre-fetch store and the homeserver alike, the thumbnail made here
    // with them.
    let owner = format!(
        "&room={}&event={}",
        percent_encoding::utf8_percent_encode(&room_id, percent_encoding::NON_ALPHANUMERIC),
        percent_encoding::utf8_percent_encode(&event_id, percent_encoding::NON_ALPHANUMERIC),
    );
    let addresses = [
        format!("?file={encoded}&width=600&height=800"),
        format!("?file={encoded}&width=600&height=800{owner}"),
        format!("?file={encoded}"),
        format!("?file={encoded}{owner}"),
        format!("?file={encoded}&within=100000000{owner}"),
    ];
    for address in &addresses {
        let shown = client
            .get(running.url(&format!(
                "/_dirac/media/{account}/encrypted/{server_name}/{media_id}{address}"
            )))
            .header("cookie", &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(shown.status(), 200, "before the deletion: {address}");
    }
    let status = async |address: String| {
        client
            .get(running.url(&format!(
                "/_dirac/media/{account}/encrypted/{server_name}/{address}"
            )))
            .header("cookie", &cookie)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16()
    };
    // What is kept here is answered without the homeserver, and what is not
    // is not fetched for it.
    assert_eq!(
        status(format!("{media_id}?file={encoded}&kept=true")).await,
        200
    );
    let mut unseen = file.clone();
    unseen["url"] = json!(format!("mxc://{server_name}/neverfetched"));
    let unseen = base64::Engine::encode(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
        serde_json::to_vec(&unseen).unwrap(),
    );
    assert_eq!(
        status(format!("neverfetched?file={unseen}&kept=true")).await,
        404
    );
    let seen = tab
        .subscribe(Some(&me), "timeline", live_timeline(&room_id), None)
        .await;
    tab.wait(seen, "the picture shown to the receiver", |s| {
        s.list
            .iter()
            .any(|item| item["eventId"] == event_id.as_str())
            .then_some(())
    })
    .await;
    tab.request(
        Some(&sender),
        "timeline.redact",
        json!({ "roomId": room_id, "focus": { "t": "live" }, "showHidden": false,
                "itemId": item_id }),
    )
    .await;
    tab.wait(seen, "the deletion seen by the receiver", |s| {
        s.list
            .iter()
            .any(|item| item["eventId"] == event_id.as_str() && item["body"]["t"] == "redacted")
            .then_some(())
    })
    .await;
    for address in &addresses {
        let gone = client
            .get(running.url(&format!(
                "/_dirac/media/{account}/encrypted/{server_name}/{media_id}{address}"
            )))
            .header("cookie", &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(gone.status(), 410, "after the deletion: {address}");
    }
    // A pack that offers the same picture still shows it, fetched for that
    // and not kept again.
    assert_eq!(
        status(format!("{media_id}?file={encoded}&pack=true")).await,
        200
    );
    let deadline = tokio::time::Instant::now() + PATIENCE;
    loop {
        let state = prefetch_state(&mut tab).await;
        if state["pictures"]["items"] == 0 && state["generated"]["items"] == 0 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "still kept after the deletion: {state}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    drop(tab);
    running.stop().await;
    let _ = std::fs::remove_dir_all(dir);
}
