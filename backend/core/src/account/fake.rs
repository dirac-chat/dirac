//! A homeserver for unit tests: a socket on the loopback address that
//! answers each request with what a test's function says.

use std::sync::{Arc, Mutex};

use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// One request as the fake homeserver received it.
pub(crate) struct Received {
    pub method: String,
    pub path: String,
    /// The path with its query string, as sent.
    pub target: String,
    pub body: Value,
}

/// Every request a fake homeserver received, as "METHOD target", in order.
pub(crate) type Log = Arc<Mutex<Vec<String>>>;

type Answer = dyn Fn(&Received) -> (u16, Value) + Send + Sync;

/// Starts the homeserver and returns its base URL. It runs until the test's
/// runtime ends.
pub(crate) async fn homeserver(
    answer: impl Fn(&Received) -> (u16, Value) + Send + Sync + 'static,
) -> String {
    homeserver_logged(answer).await.0
}

/// Like `homeserver`, and also returns the log of every request it received,
/// written before the request is answered.
pub(crate) async fn homeserver_logged(
    answer: impl Fn(&Received) -> (u16, Value) + Send + Sync + 'static,
) -> (String, Log) {
    let answer: Arc<Answer> = Arc::new(answer);
    let log = Log::default();
    let written = log.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let answer = answer.clone();
            let written = written.clone();
            tokio::spawn(async move {
                let Some(received) = read(&mut socket).await else {
                    return;
                };
                written
                    .lock()
                    .unwrap()
                    .push(format!("{} {}", received.method, received.target));
                // An answer may wait for the test (a request it holds): it
                // waits off the runtime's threads, which go on meanwhile.
                let (status, body) = tokio::task::spawn_blocking(move || answer(&received))
                    .await
                    .unwrap();
                // Status 0: the connection drops with no answer, as one
                // lost on the way back.
                if status == 0 {
                    return;
                }
                // A body naming `__location` is a redirect there.
                let location = body
                    .get("__location")
                    .and_then(Value::as_str)
                    .map(|location| format!("location: {location}\r\n"))
                    .unwrap_or_default();
                let body = body.to_string();
                let response = format!(
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\n{location}\
                     content-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes()).await;
            });
        }
    });
    (format!("http://{address}"), log)
}

async fn read(socket: &mut tokio::net::TcpStream) -> Option<Received> {
    let mut data = Vec::new();
    let mut buffer = [0; 8192];
    let head_end = loop {
        if let Some(at) = data.windows(4).position(|w| w == b"\r\n\r\n") {
            break at + 4;
        }
        match socket.read(&mut buffer).await {
            Ok(0) | Err(_) => return None,
            Ok(read) => data.extend_from_slice(&buffer[..read]),
        }
    };
    let head = String::from_utf8_lossy(&data[..head_end]).to_string();
    let length = head
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse::<usize>().ok())
                .flatten()
        })
        .unwrap_or(0);
    while data.len() < head_end + length {
        match socket.read(&mut buffer).await {
            Ok(0) | Err(_) => return None,
            Ok(read) => data.extend_from_slice(&buffer[..read]),
        }
    }
    let mut request_line = head.lines().next()?.split_whitespace();
    let method = request_line.next()?.to_owned();
    let target = request_line.next()?.to_owned();
    let path = target.split('?').next()?.to_owned();
    let body = serde_json::from_slice(&data[head_end..head_end + length]).unwrap_or(Value::Null);
    Some(Received {
        method,
        path,
        target,
        body,
    })
}

/// What every homeserver here answers before a login: its versions, with
/// simplified sliding sync, and the password login.
pub(crate) fn basics(received: &Received) -> Option<(u16, Value)> {
    Some(match received.path.as_str() {
        "/_matrix/client/versions" => (
            200,
            serde_json::json!({
                "versions": ["v1.11"],
                "unstable_features": { "org.matrix.simplified_msc3575": true },
            }),
        ),
        "/_matrix/client/v3/login" if received.method == "GET" => (
            200,
            serde_json::json!({ "flows": [{ "type": "m.login.password" }] }),
        ),
        _ if received.path.starts_with("/.well-known/")
            || received.path.contains("auth_metadata")
            || received.path.contains("auth_issuer") =>
        {
            (
                404,
                serde_json::json!({ "errcode": "M_UNRECOGNIZED", "error": "no" }),
            )
        }
        _ => return None,
    })
}

/// `server.sync_joined_room(client, room_id)`, without the spin that the
/// mocked homeserver's scoped mocks may fall into (`Scoped`): its sync mock
/// is dropped in there, with the task's cooperative budget turned off.
pub(crate) async fn sync_joined_room(
    server: &matrix_sdk::test_utils::mocks::MatrixMockServer,
    client: &matrix_sdk::Client,
    room_id: impl Into<matrix_sdk::ruma::OwnedRoomId>,
) -> matrix_sdk::Room {
    tokio::task::unconstrained(server.sync_joined_room(client, room_id)).await
}

/// A scoped mock of the mocked homeserver (`mount_as_scoped`), dropped on a
/// thread of its own. wiremock takes it down by blocking, with an executor
/// of its own, on a Tokio lock; inside a Tokio task that has used up its
/// cooperative budget, that lock is refused and its waker woken at once, so
/// the drop polls it again and again, forever. Outside the runtime there is
/// no budget to run out of.
pub(crate) struct Scoped<T: Send + 'static>(Option<T>);

impl<T: Send + 'static> Scoped<T> {
    pub(crate) fn new(guard: T) -> Self {
        Self(Some(guard))
    }
}

impl<T: Send + 'static> Drop for Scoped<T> {
    fn drop(&mut self) {
        let Some(guard) = self.0.take() else {
            return;
        };
        let dropped = std::thread::spawn(move || drop(guard)).join();
        // A mock not asked as expected fails the test, as it would have
        // inline; not again while the test is failing already.
        if let Err(panic) = dropped
            && !std::thread::panicking()
        {
            std::panic::resume_unwind(panic);
        }
    }
}
