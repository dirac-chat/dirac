//! The desktop app's own commands, for its browser tabs: what the app's
//! window asks of the app (its settings, its notifications' state, its
//! updates, what the page keeps between starts ...), a tab asks the same way,
//! so that a tab is one more window of the app. The app names each command
//! it answers tabs with ([`AppBridge::command`]); the page asks
//! `POST /_dirac/app/<command>` with the command's arguments as JSON and gets
//! its answer as JSON, and hears the app's notices (what the window hears as
//! events) on `GET /_dirac/app/notices?view=<name>`, where the name is one the
//! page made for itself: while it listens, the app knows that this tab is
//! open. A Dirac server has no app: it answers neither.

use std::{
    collections::HashMap,
    pin::Pin,
    sync::{Arc, Mutex, PoisonError, RwLock},
    time::{Duration, Instant},
};

use axum::{
    body::Body,
    extract::{Extension, Path, Query, State},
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
/// How long a tab whose connection ended still counts as open: a browser
/// opens it again a few seconds after it broke.
const COMES_BACK_WITHIN: Duration = Duration::from_secs(10);
/// How long the name a page makes for itself may be.
const VIEW_LIMIT: usize = 64;

/// A tab that listens, or did until a moment ago.
#[derive(Default)]
struct Presence {
    connections: usize,
    left: Option<Instant>,
}

type Views = Arc<Mutex<HashMap<String, Presence>>>;

/// Counts a tab as open until it is dropped with the tab's connection.
struct Present(Views, String);

impl Present {
    fn new(views: &Views, view: String) -> Self {
        let mut all = views.lock().unwrap_or_else(PoisonError::into_inner);
        all.retain(|_, one| one.is_open());
        all.entry(view.clone()).or_default().connections += 1;
        Self(views.clone(), view)
    }
}

impl Drop for Present {
    fn drop(&mut self) {
        let mut all = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(one) = all.get_mut(&self.1) {
            one.connections -= 1;
            one.left = Some(Instant::now());
        }
    }
}

impl Presence {
    fn is_open(&self) -> bool {
        self.connections > 0
            || self
                .left
                .is_some_and(|left| left.elapsed() < COMES_BACK_WITHIN)
    }
}

/// Whether `view` can be the name of a tab.
pub fn is_view_name(view: &str) -> bool {
    !view.is_empty()
        && view.len() <= VIEW_LIMIT
        && view
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// The commands and notices the app shares with its tabs.
pub struct AppBridge {
    commands: RwLock<HashMap<String, Command>>,
    notices: tokio::sync::broadcast::Sender<Arc<str>>,
    views: Views,
}

impl Default for AppBridge {
    fn default() -> Self {
        Self {
            commands: RwLock::new(HashMap::new()),
            notices: tokio::sync::broadcast::Sender::new(NOTICES_BEHIND),
            views: Views::default(),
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

    /// Whether the tab of this name is open.
    pub fn is_open(&self, view: &str) -> bool {
        self.views
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(view)
            .is_some_and(Presence::is_open)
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

#[derive(serde::Deserialize)]
pub(crate) struct Listening {
    view: Option<String>,
}

/// `GET /_dirac/app/notices`: the app's notices, as server-sent events,
/// from now on.
pub(crate) async fn notices(
    State(server): State<Arc<Server>>,
    Query(Listening { view }): Query<Listening>,
) -> Response<Body> {
    let Some(bridge) = server.app_bridge() else {
        return crate::web::status(StatusCode::NOT_FOUND, "not found");
    };
    let present = view
        .filter(|view| is_view_name(view))
        .map(|view| Present::new(&bridge.views, view));
    let receiver = bridge.notices.subscribe();
    // A first line at once, so that the page knows it is heard from now on.
    let opened = futures_util::stream::once(async {
        Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b": open\n\n"))
    });
    let stream =
        futures_util::stream::unfold((receiver, present), |(mut receiver, present)| async move {
            match receiver.recv().await {
                Ok(notice) => Some((format!("data: {notice}\n\n"), (receiver, present))),
                // It fell behind: it is told so, and loads again.
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => Some((
                    "event: behind\ndata: {}\n\n".to_owned(),
                    (receiver, present),
                )),
                Err(tokio::sync::broadcast::error::RecvError::Closed) => None,
            }
        })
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tab_is_open_while_it_listens_and_a_moment_after() {
        let bridge = AppBridge::default();
        assert!(!bridge.is_open("one"));
        let first = Present::new(&bridge.views, "one".to_owned());
        let again = Present::new(&bridge.views, "one".to_owned());
        assert!(bridge.is_open("one"));
        assert!(!bridge.is_open("two"));
        drop(first);
        drop(again);
        assert!(bridge.is_open("one"), "its connection only broke");
        bridge.views.lock().unwrap().get_mut("one").unwrap().left =
            Instant::now().checked_sub(COMES_BACK_WITHIN);
        assert!(!bridge.is_open("one"));
        // And is forgotten with the next one that comes.
        let _other = Present::new(&bridge.views, "two".to_owned());
        assert_eq!(bridge.views.lock().unwrap().len(), 1);
    }

    #[test]
    fn a_tab_s_name_is_a_plain_word() {
        assert!(is_view_name("7f3c0b1e-4a6e-4d43-9d9c-2a1b5c3d0b6f"));
        for name in ["", "a b", "a/b", "ä", &"a".repeat(65)] {
            assert!(!is_view_name(name), "{name}");
        }
    }
}
