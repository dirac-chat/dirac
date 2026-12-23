//! The desktop app's own commands, for its browser tabs: what the app's
//! window asks of the app (its settings, its notifications' state, its
//! updates, what the page keeps between starts ...), a tab asks the same way,
//! so that a tab is one more window of the app. The app names each command
//! it answers tabs with ([`AppBridge::command`]); the page asks
//! `POST /_dirac/app/<command>` with the command's arguments as JSON and gets
//! its answer as JSON, and hears the app's notices (what the window hears as
//! events) on `GET /_dirac/app/notices`. A Dirac server has no app: it
//! answers neither.

use std::{
    collections::HashMap,
    pin::Pin,
    sync::{Arc, RwLock},
};

use axum::{
    body::Body,
    extract::{Extension, Path, State},
    http::{HeaderValue, Response, StatusCode, header},
};
use futures_util::StreamExt;

use crate::Server;

/// What a command answers: its value as JSON, or why it failed.
pub type Answer = Pin<Box<dyn Future<Output = Result<serde_json::Value, String>> + Send>>;
/// One of the app's commands, given who asks and its arguments.
pub type Command = Arc<dyn Fn(Caller, serde_json::Value) -> Answer + Send + Sync>;

/// Who asks a command: the browser that asks it, by its session with the
/// app, as the window is known by its label.
#[derive(Clone, Debug)]
pub struct Caller {
    pub session: String,
}

/// The most a page sends a command at once: what it keeps between starts,
/// with room.
const ARGUMENTS_LIMIT: usize = 16 << 20;
/// How many notices a tab that reads slowly may fall behind before it
/// misses some (it then loads again what it holds).
const NOTICES_BEHIND: usize = 256;

/// The commands and notices the app shares with its tabs.
pub struct AppBridge {
    commands: RwLock<HashMap<String, Command>>,
    notices: tokio::sync::broadcast::Sender<Arc<str>>,
}

impl Default for AppBridge {
    fn default() -> Self {
        Self {
            commands: RwLock::new(HashMap::new()),
            notices: tokio::sync::broadcast::Sender::new(NOTICES_BEHIND),
        }
    }
}

impl AppBridge {
    /// Answers the tabs' `name` with `command`, as the window's is answered.
    pub fn command(&self, name: &str, command: Command) {
        self.commands
            .write()
            .unwrap()
            .insert(name.to_owned(), command);
    }

    /// Tells every tab what the window hears as the event `event`.
    pub fn notice(&self, event: &str, payload: serde_json::Value) {
        let notice = serde_json::json!({ "event": event, "payload": payload }).to_string();
        let _ = self.notices.send(Arc::from(notice));
    }

    fn find(&self, name: &str) -> Option<Command> {
        self.commands.read().unwrap().get(name).cloned()
    }

    /// The names of the commands it answers, for a test.
    pub fn names(&self) -> Vec<String> {
        let mut names: Vec<String> = self.commands.read().unwrap().keys().cloned().collect();
        names.sort();
        names
    }
}

fn json(status: StatusCode, value: &serde_json::Value) -> Response<Body> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(value.to_string()))
        .unwrap()
}

/// `POST /_dirac/app/<command>`: runs the app's command for a tab.
pub(crate) async fn command(
    State(server): State<Arc<Server>>,
    Path(name): Path<String>,
    Extension(session): Extension<crate::Session>,
    body: axum::body::Bytes,
) -> Response<Body> {
    let Some(bridge) = server.app_bridge() else {
        return crate::web::status(StatusCode::NOT_FOUND, "not found");
    };
    let Some(command) = bridge.find(&name) else {
        return crate::web::status(
            StatusCode::NOT_FOUND,
            "the app has no such command for tabs",
        );
    };
    if body.len() > ARGUMENTS_LIMIT {
        return crate::web::status(StatusCode::PAYLOAD_TOO_LARGE, "too much at once");
    }
    let arguments = if body.is_empty() {
        serde_json::Value::Object(Default::default())
    } else {
        match serde_json::from_slice(&body) {
            Ok(value) => value,
            Err(_) => return crate::web::status(StatusCode::BAD_REQUEST, "not JSON"),
        }
    };
    match command(Caller { session: session.0 }, arguments).await {
        Ok(value) => json(StatusCode::OK, &value),
        Err(error) => json(
            StatusCode::UNPROCESSABLE_ENTITY,
            &serde_json::json!({ "error": error }),
        ),
    }
}

/// `GET /_dirac/app/notices`: the app's notices, as server-sent events,
/// from now on until the tabs are turned off.
pub(crate) async fn notices(State(server): State<Arc<Server>>) -> Response<Body> {
    let Some(bridge) = server.app_bridge() else {
        return crate::web::status(StatusCode::NOT_FOUND, "not found");
    };
    let receiver = bridge.notices.subscribe();
    // A first line at once, so that the page knows it is heard from now on.
    let opened = futures_util::stream::once(async {
        Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b": open\n\n"))
    });
    let mut closing = server.closing.subscribe();
    let closed = async move {
        let _ = closing.wait_for(|closing| *closing).await;
    };
    let stream = futures_util::stream::unfold(receiver, |mut receiver| async move {
        match receiver.recv().await {
            Ok(notice) => Some((format!("data: {notice}\n\n"), receiver)),
            // It fell behind: it is told so, and loads again.
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                Some(("event: behind\ndata: {}\n\n".to_owned(), receiver))
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => None,
        }
    })
    .take_until(closed)
    .map(|line| Ok::<_, std::io::Error>(axum::body::Bytes::from(line)));
    let mut response = Response::new(Body::from_stream(opened.chain(stream)));
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}
