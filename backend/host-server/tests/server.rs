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
        let child = std::process::Command::new(env!("CARGO_BIN_EXE_dirac-server"))
            .env_remove("RUST_LOG")
            .env("DIRAC_SERVER_LISTEN", addr.to_string())
            .env("DIRAC_SERVER_DATA", dir.join("data"))
            .env("DIRAC_SERVER_WEB", dir.join("web"))
            .env("DIRAC_SERVER_SECRET_FILE", dir.join("secret"))
            .env("DIRAC_SERVER_TRUSTED_PROXIES", "127.0.0.1")
            .env("DIRAC_SERVER_TURN_LISTEN", turn.to_string())
            .env("DIRAC_SERVER_RELAY_PRIVATE", "1")
            .stderr(std::fs::File::create(dir.join("log")).unwrap())
            .spawn()
            .expect("the server starts");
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
