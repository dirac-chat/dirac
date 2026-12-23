//! The Dirac server's own process, as its image runs it: what it answers
//! browsers and writes to its log. No homeserver is needed.

#![cfg(all(target_os = "linux", feature = "turn"))]

use std::{
    net::SocketAddr,
    path::PathBuf,
    time::{Duration, Instant},
};

/// A secret of the owner's own, short enough that wrong guesses count.
const SECRET: &str = "a secret of our own";
const PATIENCE: Duration = Duration::from_secs(20);

fn free_port() -> SocketAddr {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
}

struct Running {
    child: std::process::Child,
    addr: SocketAddr,
    turn: SocketAddr,
    dir: PathBuf,
}

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl Running {
    async fn start(name: &str) -> Self {
        Self::start_with(name, |_| {}).await
    }

    /// The server, its command changed by `with`.
    async fn start_with(name: &str, with: impl FnOnce(&mut std::process::Command)) -> Self {
        let dir = std::env::temp_dir().join(format!("dirac-run-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("web")).unwrap();
        std::fs::write(dir.join("web/index.html"), "<html><head></head></html>").unwrap();
        std::fs::write(dir.join("secret"), SECRET).unwrap();
        let addr = free_port();
        let turn = std::net::UdpSocket::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap();
        let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_dirac-server"));
        command
            .env_remove("RUST_LOG")
            .env("DIRAC_SERVER_LISTEN", addr.to_string())
            .env("DIRAC_SERVER_DATA", dir.join("data"))
            .env("DIRAC_SERVER_WEB", dir.join("web"))
            .env("DIRAC_SERVER_SECRET_FILE", dir.join("secret"))
            .env("DIRAC_SERVER_TRUSTED_PROXIES", "127.0.0.1")
            .env("DIRAC_SERVER_TURN_LISTEN", turn.to_string())
            .env("DIRAC_SERVER_RELAY_PRIVATE", "1")
            .stderr(std::fs::File::create(dir.join("log")).unwrap());
        with(&mut command);
        let child = command.spawn().expect("the server starts");
        let running = Self {
            child,
            addr,
            turn,
            dir,
        };
        let since = Instant::now();
        while client()
            .get(running.url("/_dirac/health"))
            .send()
            .await
            .is_err()
        {
            assert!(since.elapsed() < PATIENCE, "{}", running.log());
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        running
    }

    fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.addr)
    }

    fn log(&self) -> String {
        std::fs::read_to_string(self.dir.join("log")).unwrap_or_default()
    }
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(PATIENCE)
        .build()
        .unwrap()
}

/// What the call relay's port hears that is no call's stays out of the log.
#[tokio::test]
async fn the_log_has_no_line_for_each_packet() {
    let running = Running::start("quiet").await;
    let before = running.log();
    assert!(before.contains("the Dirac server is listening"), "{before}");
    let socket = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
    for _ in 0..50 {
        // Data for a channel nobody opened, and something else entirely.
        socket
            .send_to(&[0x40, 0, 0, 1, 0], running.turn)
            .await
            .unwrap();
        socket.send_to(b"hello", running.turn).await.unwrap();
    }
    // A request the relay does answer, once it has read the rest.
    let binding = [
        0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1,
    ];
    socket.send_to(&binding, running.turn).await.unwrap();
    let mut buf = [0u8; 100];
    tokio::time::timeout(PATIENCE, socket.recv(&mut buf))
        .await
        .expect("the relay answers")
        .unwrap();
    assert_eq!(running.log(), before);
}

/// A connection that sent the head of a sign-in and one byte of its form.
async fn begun_sign_in(running: &Running) -> tokio::net::TcpStream {
    use tokio::io::AsyncWriteExt;
    let mut stream = tokio::net::TcpStream::connect(running.addr).await.unwrap();
    let head = format!(
        "POST /_dirac/signin HTTP/1.1\r\nHost: {0}\r\nOrigin: http://{0}\r\n\
         Content-Type: application/x-www-form-urlencoded\r\nContent-Length: 100\r\n\r\ns",
        running.addr
    );
    stream.write_all(head.as_bytes()).await.unwrap();
    stream
}

/// Signs a browser in: the status, and its cookie.
async fn sign_in(running: &Running, secret: &str, headers: &[(&str, &str)]) -> (u16, String) {
    let mut request = client().post(running.url("/_dirac/signin"));
    if !headers.iter().any(|(name, _)| *name == "origin") {
        request = request.header("origin", format!("http://{}", running.addr));
    }
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let answer = request.form(&[("secret", secret)]).send().await.unwrap();
    let cookie = answer.headers().get("set-cookie");
    let cookie = cookie.map(|cookie| cookie.to_str().unwrap().split(';').next().unwrap());
    (
        answer.status().as_u16(),
        cookie.unwrap_or_default().to_owned(),
    )
}

/// With many sign-ins begun and none finished, a whole one is taken, and
/// those that came first are answered.
#[tokio::test]
async fn a_sign_in_waits_for_no_other() {
    use std::os::unix::process::CommandExt;
    use tokio::io::AsyncReadExt;
    let running = Running::start_with("forms", |command| {
        // SAFETY: setting a limit is all it does between fork and exec.
        unsafe {
            command.pre_exec(|| {
                let mut limit = libc::rlimit {
                    rlim_cur: 0,
                    rlim_max: 0,
                };
                libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit);
                limit.rlim_cur = 128;
                libc::setrlimit(libc::RLIMIT_NOFILE, &limit);
                Ok(())
            })
        };
    })
    .await;
    let mut begun = Vec::new();
    for _ in 0..300 {
        begun.push(begun_sign_in(&running).await);
    }
    let (status, cookie) = sign_in(&running, SECRET, &[]).await;
    assert_eq!(status, 303);
    assert!(cookie.starts_with("dirac-server="));
    let mut answer = [0u8; 12];
    tokio::time::timeout(PATIENCE, begun[0].read_exact(&mut answer))
        .await
        .expect("the first one is answered")
        .unwrap();
    assert_eq!(&answer, b"HTTP/1.1 408");
}

/// The server holds more open at once than the 1024 a container may start
/// it with.
#[tokio::test]
async fn the_server_may_open_more_than_it_was_started_with() {
    use std::os::unix::process::CommandExt;
    let running = Running::start_with("files", |command| {
        // SAFETY: as above.
        unsafe {
            command.pre_exec(|| {
                let limit = libc::rlimit {
                    rlim_cur: 128,
                    rlim_max: 4096,
                };
                libc::setrlimit(libc::RLIMIT_NOFILE, &limit);
                Ok(())
            })
        };
    })
    .await;
    let mut open = Vec::new();
    for _ in 0..300 {
        open.push(tokio::net::TcpStream::connect(running.addr).await.unwrap());
    }
    let health = client().get(running.url("/_dirac/health")).send().await;
    assert_eq!(health.unwrap().status(), 200);
}

/// The address the proxy names counts, whether it adds it to the line that
/// came or in a line of its own.
#[tokio::test]
async fn wrong_secrets_count_for_the_address_the_proxy_names() {
    let running = Running::start("forwarded").await;
    let origin = format!("https://{}", running.addr);
    for (joined, proxy) in [(true, "198.51.100.1"), (false, "198.51.100.2")] {
        for guess in 0..6 {
            let before = format!("203.0.113.{guess}");
            let line = format!("{before}, {proxy}");
            let named: &[_] = if joined {
                &[("x-forwarded-for", line.as_str())]
            } else {
                &[
                    ("x-forwarded-for", before.as_str()),
                    ("x-forwarded-for", proxy),
                ]
            };
            let mut headers = vec![("origin", origin.as_str()), ("x-forwarded-proto", "https")];
            headers.extend(named);
            let (status, _) = sign_in(&running, "not the secret", &headers).await;
            assert_eq!(
                status,
                if guess < 5 { 401 } else { 429 },
                "{joined} {guess}"
            );
        }
    }
}

/// Requests as the script of Element Call's frame sends them.
fn from_the_frame(running: &Running, cookie: &str) -> reqwest::header::HeaderMap {
    let origin = format!("http://{}", running.addr);
    [
        ("cookie", cookie),
        ("origin", origin.as_str()),
        ("sec-fetch-site", "same-origin"),
        ("sec-fetch-mode", "cors"),
        ("sec-fetch-dest", "empty"),
    ]
    .into_iter()
    .map(|(name, value)| (name.parse().unwrap(), value.parse().unwrap()))
    .collect()
}

/// The server's address that sends a call's request on to `to`.
fn relayed(running: &Running, route: &str, to: &str) -> String {
    let to: String = url::form_urlencoded::byte_serialize(to.as_bytes()).collect();
    running.url(&format!("{route}?to={to}"))
}

/// Has `running` learn of a call's server at `sfu`, from a call service of
/// this test's.
async fn learn_sfu(running: &Running, cookie: &str, sfu: SocketAddr) {
    let service = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = service.local_addr().unwrap();
    let answer = serde_json::json!({ "url": format!("ws://{sfu}"), "jwt": "a" }).to_string();
    let app = axum::Router::new().fallback(move || async move { answer });
    tokio::spawn(async move { axum::serve(service, app).await.unwrap() });
    let to = relayed(
        running,
        "/_dirac/relay",
        &format!("http://{address}/sfu/get"),
    );
    let headers = from_the_frame(running, cookie);
    let asked = client().post(to).headers(headers).body("{}").send().await;
    assert_eq!(asked.unwrap().status(), 200);
}

/// A call's request that cannot be sent on is logged with the server it was
/// for, and nothing else of its address.
#[tokio::test]
async fn the_log_names_a_calls_server_alone() {
    let running = Running::start("address").await;
    let (_, cookie) = sign_in(&running, SECRET, &[]).await;
    let nobody = free_port();
    learn_sfu(&running, &cookie, nobody).await;
    let to = format!("http://{nobody}/rtc/validate?access_token=not-for-the-log");
    let answer = client()
        .get(relayed(&running, "/_dirac/relay", &to))
        .headers(from_the_frame(&running, &cookie))
        .send()
        .await
        .unwrap();
    assert_eq!(answer.status(), 502);
    let log = running.log();
    assert!(log.contains("a call request could not be sent on"), "{log}");
    assert!(log.contains(&nobody.to_string()), "{log}");
    assert!(!log.contains("not-for-the-log"), "{log}");
}

/// Signing out ends the call a browser is in: its signaling closes, as its
/// tabs' sockets do, and another browser's goes on.
#[tokio::test]
async fn signing_out_ends_a_browsers_call() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};
    let running = Running::start("sign-out").await;
    // A call's server that says back what it is told.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let sfu = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                while let Some(Ok(message)) = socket.next().await {
                    if message.is_text() && socket.send(message).await.is_err() {
                        break;
                    }
                }
            });
        }
    });
    let mut calls = Vec::new();
    for _ in 0..2 {
        let (_, cookie) = sign_in(&running, SECRET, &[]).await;
        learn_sfu(&running, &cookie, sfu).await;
        let to = relayed(&running, "/_dirac/relay/socket", &format!("ws://{sfu}/rtc"));
        let mut request = to.replacen("http", "ws", 1).into_client_request().unwrap();
        for (name, value) in from_the_frame(&running, &cookie) {
            request.headers_mut().insert(name.unwrap(), value);
        }
        let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        socket.send(Message::text("offer")).await.unwrap();
        assert_eq!(
            socket.next().await.unwrap().unwrap(),
            Message::text("offer")
        );
        calls.push((cookie, socket));
    }
    let (mut goes_on, mut ends) = (calls.pop().unwrap(), calls.pop().unwrap());
    let out = client()
        .post(running.url("/_dirac/signout"))
        .headers(from_the_frame(&running, &ends.0))
        .send()
        .await
        .unwrap();
    assert_eq!(out.status(), 303);
    let last = tokio::time::timeout(PATIENCE, ends.1.next())
        .await
        .expect("the call ends");
    assert!(!matches!(last, Some(Ok(Message::Text(_)))), "{last:?}");
    goes_on.1.send(Message::text("still here")).await.unwrap();
    let said = goes_on.1.next().await.unwrap().unwrap();
    assert_eq!(said, Message::text("still here"));
}

/// The server says so when the secret's file is open to other users.
#[tokio::test]
async fn a_shared_secret_file_is_named_in_the_log() {
    use std::os::unix::fs::PermissionsExt;
    for (mode, said) in [(0o644, true), (0o600, false)] {
        let running = Running::start_with("shared", |command| {
            let file = command
                .get_envs()
                .find_map(|(name, value)| (name == "DIRAC_SERVER_SECRET_FILE").then_some(value?));
            let mode = std::fs::Permissions::from_mode(mode);
            std::fs::set_permissions(file.unwrap(), mode).unwrap();
        })
        .await;
        let log = running.log();
        let warned = log.contains("the sign-in secret file can be read by others");
        assert_eq!(warned, said, "{mode:o}: {log}");
    }
}
