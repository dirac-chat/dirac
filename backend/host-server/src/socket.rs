//! The protocol over a WebSocket: each tab is one connection to the
//! backend, as each window of the desktop app is.
//!
//! A text frame from the tab is one `Up`, as JSON; a text frame to it is a
//! JSON array of `Down`, in the order the backend sent them: whatever piled
//! up while the last frame went out goes in the next. The tab may send the
//! frame `ping` at any time, outside the protocol, and gets `pong`: that is
//! how it notices a link that died without closing. The server pings too,
//! so that proxies in between keep the link open. A closed socket closes the
//! connection and every stream it had open; a tab that comes back opens them
//! again on a new one. Signing out of the server closes the sockets of that
//! session.

use std::{sync::Arc, time::Duration};

use axum::{
    Extension,
    body::Body,
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::Response,
};
use dirac_core::protocol::{Down, Up};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::{broadcast, mpsc};

use crate::{Reached, Server, Session, auth::Auth};

/// How many messages at most go to a tab in one frame.
const BATCH: usize = 512;
/// How often the server pings an open socket.
const PING_EVERY: Duration = Duration::from_secs(20);
/// The largest frame a tab may send: a command's parameters, never a file.
const MAX_FRAME: usize = 16 * 1024 * 1024;

enum Out {
    Down(Down),
    Pong,
}

pub(crate) async fn upgrade(
    State(server): State<Arc<Server>>,
    Extension(Session(session)): Extension<Session>,
    Extension(reached): Extension<Reached>,
    ws: WebSocketUpgrade,
) -> Response<Body> {
    // Before the answer, with which the browser has its socket; it goes with
    // the task, also if there never is one.
    let open = (!reached.https).then(|| Plain::new(server.clone(), &session));
    ws.max_message_size(MAX_FRAME)
        .max_frame_size(MAX_FRAME)
        .on_upgrade(move |socket| async move {
            let _open = open;
            run(server, session, socket).await;
        })
}

/// A socket of the desktop app's tabs over HTTP, while it is open.
struct Plain {
    server: Arc<Server>,
    session: String,
}

impl Plain {
    fn new(server: Arc<Server>, session: &str) -> Self {
        let session = Auth::session_key(session);
        if let Some(tabs) = server.tabs() {
            tabs.socket(&session, true);
        }
        Self { server, session }
    }
}

impl Drop for Plain {
    fn drop(&mut self) {
        if let Some(tabs) = self.server.tabs() {
            tabs.socket(&self.session, false);
        }
    }
}

async fn run(server: Arc<Server>, session: String, socket: WebSocket) {
    let (mut to_tab, mut from_tab) = socket.split();
    let (out, mut outgoing) = mpsc::unbounded_channel::<Out>();
    let sink = out.clone();
    let conn = server.backend.connect(Arc::new(move |down| {
        // Nobody to tell once the socket is gone.
        let _ = sink.send(Out::Down(down));
    }));
    let mut closing = server.closing.subscribe();
    let mut signed_out = server.signed_out.subscribe();
    let key = Auth::session_key(&session);
    tracing::debug!("a tab attached");

    let writer = async {
        let mut ping = tokio::time::interval(PING_EVERY);
        ping.tick().await;
        loop {
            let frame = tokio::select! {
                next = outgoing.recv() => match next {
                    None => break,
                    Some(Out::Pong) => Message::Text("pong".into()),
                    Some(Out::Down(first)) => {
                        let mut batch = vec![first];
                        let mut pong = false;
                        while batch.len() < BATCH {
                            match outgoing.try_recv() {
                                Ok(Out::Down(down)) => batch.push(down),
                                Ok(Out::Pong) => pong = true,
                                Err(_) => break,
                            }
                        }
                        let text = match serde_json::to_string(&batch) {
                            Ok(text) => text,
                            Err(error) => {
                                tracing::error!(%error, "could not write messages for a tab");
                                break;
                            }
                        };
                        if to_tab.send(Message::Text(text.into())).await.is_err() {
                            break;
                        }
                        if !pong {
                            continue;
                        }
                        Message::Text("pong".into())
                    }
                },
                _ = ping.tick() => Message::Ping(Vec::new().into()),
                _ = closing.changed() => {
                    let _ = to_tab.send(Message::Close(None)).await;
                    break;
                }
                gone = signed_out.recv() => {
                    let ours = match gone {
                        Ok(gone) => gone == key,
                        // Missed which: whether this one still stands says.
                        Err(broadcast::error::RecvError::Lagged(_)) => !server.auth.check(&session),
                        Err(broadcast::error::RecvError::Closed) => true,
                    };
                    tracing::debug!(ours, "a session was signed out");
                    if !ours {
                        continue;
                    }
                    let _ = to_tab.send(Message::Close(None)).await;
                    break;
                }
            };
            if to_tab.send(frame).await.is_err() {
                break;
            }
        }
    };

    let reader = async {
        while let Some(Ok(message)) = from_tab.next().await {
            match message {
                Message::Text(text) if text.as_str() == "ping" => {
                    let _ = out.send(Out::Pong);
                }
                Message::Text(text) => match serde_json::from_str::<Up>(text.as_str()) {
                    Ok(up) => server.backend.handle(&conn, up),
                    // What it was is not logged: it may carry a password.
                    Err(error) => {
                        tracing::warn!(%error, "a tab sent a message that is not the protocol")
                    }
                },
                Message::Close(_) => break,
                _ => {}
            }
        }
    };

    tokio::select! {
        () = writer => {}
        () = reader => {}
    }
    conn.close();
    tracing::debug!("a tab left");
}
