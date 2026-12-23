//! Whatever a browser does, the server gets on: what a tab asks is answered
//! or refused, a tab that stopped reading holds up nothing, and the server
//! stops when told to. No homeserver is needed.

use std::{
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use dirac_core::{Backend, host::native::DirHost};
use dirac_host_server::{Server, serve, serve_tabs, web::Assets};
use futures_util::{SinkExt, StreamExt};
use tokio::{io::AsyncWriteExt, net::TcpStream};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{Message, client::IntoClientRequest},
};

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "dirac-ends-test-{name}-{}",
        dirac_core::util::random_id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// More than a connection nobody reads takes in.
const LARGE: usize = 64 << 20;

fn assets() -> Assets {
    Arc::new(|path: &str| match path {
        "index.html" => Some(b"<!doctype html><html><head></head></html>".to_vec()),
        "assets/film.mp4" => Some(vec![0; LARGE]),
        _ => None,
    })
}

/// A server on a backend without accounts, reached as a browser tab of the
/// desktop app reaches it.
struct Running {
    server: Arc<Server>,
    backend: Backend,
    addr: SocketAddr,
    cookie: String,
    stop: tokio::sync::oneshot::Sender<()>,
    done: tokio::task::JoinHandle<std::io::Result<()>>,
}

impl Running {
    async fn start(dir: &Path, tabs: bool) -> Self {
        let host = Arc::new(DirHost::new(dir.join("data"), "Dirac test"));
        let backend = Backend::start(host.clone()).await.unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = Server::for_tabs(
            backend.clone(),
            host,
            &dir.join("tabs"),
            addr.port(),
            assets(),
        )
        .unwrap();
        let cookie = format!(
            "{}={}",
            server.tabs().unwrap().cookie_name(false),
            server.auth.new_session()
        );
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let stopped = async move {
            let _ = stopped.await;
        };
        let done = if tabs {
            tokio::spawn(serve_tabs(server.clone(), listener, stopped))
        } else {
            tokio::spawn(serve(server.clone(), listener, stopped))
        };
        Self {
            server,
            backend,
            addr,
            cookie,
            stop,
            done,
        }
    }

    fn name(&self) -> String {
        self.server.tabs().unwrap().name().to_owned()
    }

    fn origin(&self) -> String {
        self.server.tabs().unwrap().origin()
    }

    /// Asks for `path` and reads nothing of the answer.
    async fn ask_and_read_nothing(&self, path: &str) -> TcpStream {
        let mut stream = TcpStream::connect(self.addr).await.unwrap();
        let request = format!(
            "GET {path} HTTP/1.1\r\nHost: {}:{}\r\nCookie: {}\r\n\r\n",
            self.name(),
            self.addr.port(),
            self.cookie
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        // Until its answer comes.
        stream.readable().await.unwrap();
        stream
    }

    async fn socket(&self) -> WebSocketStream<TcpStream> {
        let stream = TcpStream::connect(self.addr).await.unwrap();
        let mut request = format!("ws://{}:{}/_dirac/ws", self.name(), self.addr.port())
            .into_client_request()
            .unwrap();
        let headers = request.headers_mut();
        headers.insert("origin", self.origin().parse().unwrap());
        headers.insert("cookie", self.cookie.parse().unwrap());
        let (socket, _) = tokio_tungstenite::client_async(request, stream)
            .await
            .unwrap();
        socket
    }

    /// Stops the server, which has `patience` for it.
    async fn stop(self, patience: Duration) -> Result<(), &'static str> {
        let _ = self.stop.send(());
        let stopped = tokio::time::timeout(patience, self.done).await;
        self.backend.shutdown().await;
        stopped
            .map_err(|_| "the server did not stop")?
            .unwrap()
            .unwrap();
        Ok(())
    }
}

/// The next message the backend sends a tab.
async fn down(socket: &mut WebSocketStream<TcpStream>) -> serde_json::Value {
    loop {
        let message = tokio::time::timeout(Duration::from_secs(5), socket.next())
            .await
            .expect("nothing answers")
            .expect("the socket closed")
            .unwrap();
        if let Message::Text(text) = message {
            let batch: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
            return batch[0].clone();
        }
    }
}

/// Half of an emoji, as a page may cut one off, is written as JSON that no
/// Rust text can hold: the message is refused, and what waits for it hears so.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_nobody_can_read_is_answered() {
    let dir = temp("unreadable");
    let running = Running::start(&dir, true).await;
    let mut socket = running.socket().await;
    let command = r#"{"t":"req","id":7,"method":"room.setName","params":{"name":"\ud83d"}}"#;
    socket.send(Message::Text(command.into())).await.unwrap();
    let refused = down(&mut socket).await;
    assert_eq!(refused["t"], "res");
    assert_eq!(refused["id"], 7);
    assert_eq!(refused["ok"], false);
    assert_eq!(refused["error"]["code"], "bad_request");
    let stream = r#"{"t":"sub","id":8,"stream":"rooms","params":{},"account":"\ud83d"}"#;
    socket.send(Message::Text(stream.into())).await.unwrap();
    let ended = down(&mut socket).await;
    assert_eq!(ended["t"], "end");
    assert_eq!(ended["sub"], 8);
    socket.close(None).await.unwrap();
    running.stop(Duration::from_secs(10)).await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

/// A browser that stopped reading an answer (a film paused in a tab, a
/// download on hold) does not keep the server from stopping its accounts
/// before a container's ten seconds are over.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_answer_nobody_reads_does_not_hold_up_the_stop() {
    let dir = temp("stop");
    let running = Running::start(&dir, false).await;
    let _paused = running.ask_and_read_nothing("/assets/film.mp4").await;
    running.stop(Duration::from_secs(8)).await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

/// A server whose port is taken ends without having touched the accounts: a
/// session renewed just before the process ends would be lost, and what
/// starts servers starts this one again and again.
#[cfg(all(feature = "sqlcipher", feature = "turn"))]
#[test]
fn a_server_without_its_port_leaves_the_accounts_alone() {
    let dir = temp("taken");
    std::fs::create_dir(dir.join("web")).unwrap();
    std::fs::write(dir.join("web/index.html"), "<html><head></head></html>").unwrap();
    let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let ended = std::process::Command::new(env!("CARGO_BIN_EXE_dirac-server"))
        .env(
            "DIRAC_SERVER_LISTEN",
            taken.local_addr().unwrap().to_string(),
        )
        .env("DIRAC_SERVER_DATA", dir.join("data"))
        .env("DIRAC_SERVER_WEB", dir.join("web"))
        .env("DIRAC_SERVER_CALLS", "off")
        .output()
        .unwrap();
    assert!(!ended.status.success());
    let said = String::from_utf8_lossy(&ended.stderr) + String::from_utf8_lossy(&ended.stdout);
    assert!(said.contains("could not listen on"), "{said}");
    assert!(!dir.join("data").exists(), "the accounts were started");
    let _ = std::fs::remove_dir_all(dir);
}

/// The app's notices go on for as long as a tab hears them; they end when
/// the tabs are turned off, and nothing of the tabs is left running.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_apps_notices_end_with_the_tabs() {
    let dir = temp("notices");
    let running = Running::start(&dir, true).await;
    let client = reqwest::Client::builder()
        .resolve(&running.name(), running.addr)
        .build()
        .unwrap();
    let mut notices = client
        .get(format!("{}/_dirac/app/notices", running.origin()))
        .header("cookie", &running.cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(notices.status(), 200);
    assert_eq!(
        notices.chunk().await.unwrap().as_deref(),
        Some(&b": open\n\n"[..])
    );
    let bridge = running.server.app_bridge().unwrap().clone();
    let ended = tokio::spawn(async move { while let Ok(Some(_)) = notices.chunk().await {} });
    let since = std::time::Instant::now();
    running.stop(Duration::from_secs(10)).await.unwrap();
    assert!(since.elapsed() < Duration::from_secs(2), "the stop waited");
    bridge.notice("test", serde_json::json!({}));
    tokio::time::timeout(Duration::from_secs(5), ended)
        .await
        .expect("the notices went on")
        .unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

/// What a tab asks the app may hold all that the page keeps between starts.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_tab_hands_the_app_all_it_keeps() {
    let dir = temp("large");
    let running = Running::start(&dir, true).await;
    running.server.app_bridge().unwrap().command(
        "keep",
        Arc::new(|_, arguments| {
            Box::pin(async move {
                Ok(arguments["kept"]
                    .as_str()
                    .map(str::len)
                    .unwrap_or_default()
                    .into())
            })
        }),
    );
    let client = reqwest::Client::builder()
        .resolve(&running.name(), running.addr)
        .build()
        .unwrap();
    let keep = async |size: usize| {
        client
            .post(format!("{}/_dirac/app/keep", running.origin()))
            .header("cookie", &running.cookie)
            .header("origin", running.origin())
            .json(&serde_json::json!({ "kept": "x".repeat(size) }))
            .send()
            .await
            .unwrap()
    };
    let kept = keep(5 << 20).await;
    assert_eq!(kept.status(), 200);
    assert_eq!(kept.json::<usize>().await.unwrap(), 5 << 20);
    assert_eq!(keep(17 << 20).await.status(), 413);
    running.stop(Duration::from_secs(10)).await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}
