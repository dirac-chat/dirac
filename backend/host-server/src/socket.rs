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

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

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
use futures_util::{SinkExt, StreamExt, stream::SplitSink};
use tokio::{sync::mpsc, time::Instant};

use crate::{Server, Session};

/// How many messages at most go to a tab in one frame.
const BATCH: usize = 512;
/// How often the server pings an open socket.
const PING_EVERY: Duration = Duration::from_secs(20);
/// How long a tab that takes in nothing of a frame may be silent before it
/// is given up: longer than a browser's timers rest in a tab nobody looks
/// at, whose pings come once a minute then.
const SILENT_FOR: Duration = Duration::from_secs(90);
/// How long a tab may take to take in that its socket closes.
pub(crate) const CLOSE_WITHIN: Duration = Duration::from_secs(1);
/// The largest frame a tab may send: a command's parameters, never a file.
const MAX_FRAME: usize = 16 * 1024 * 1024;

enum Out {
    Down(Down),
    Pong,
}

pub(crate) async fn upgrade(
    State(server): State<Arc<Server>>,
    Extension(Session(session)): Extension<Session>,
    ws: WebSocketUpgrade,
) -> Response<Body> {
    ws.max_message_size(MAX_FRAME)
        .max_frame_size(MAX_FRAME)
        .on_upgrade(move |socket| run(server, session, socket, SILENT_FOR))
}

async fn run(server: Arc<Server>, session: String, socket: WebSocket, patience: Duration) {
    let (mut to_tab, mut from_tab) = socket.split();
    let (out, mut outgoing) = mpsc::unbounded_channel::<Out>();
    let sink = out.clone();
    let conn = server.backend.connect(Arc::new(move |down| {
        // Nobody to tell once the socket is gone.
        let _ = sink.send(Out::Down(down));
    }));
    let over = server.session_over(session);
    let heard = Mutex::new(Instant::now());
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
                        let frame = Message::Text(text.into());
                        if !deliver(&mut to_tab, frame, &heard, patience).await {
                            break;
                        }
                        if !pong {
                            continue;
                        }
                        Message::Text("pong".into())
                    }
                },
                _ = ping.tick() => Message::Ping(Vec::new().into()),
            };
            if !deliver(&mut to_tab, frame, &heard, patience).await {
                break;
            }
        }
    };

    let reader = async {
        while let Some(Ok(message)) = from_tab.next().await {
            *heard.lock().unwrap() = Instant::now();
            match message {
                Message::Text(text) if text.as_str() == "ping" => {
                    let _ = out.send(Out::Pong);
                }
                Message::Text(text) => match serde_json::from_str::<Up>(text.as_str()) {
                    Ok(up) => server.backend.handle(&conn, up),
                    // What it was is not logged: it may carry a password.
                    Err(error) => {
                        tracing::warn!(%error, "a tab sent a message that is not the protocol");
                        if let Some(down) = Up::unreadable(text.as_str()) {
                            conn.send(down);
                        }
                    }
                },
                Message::Close(_) => break,
                _ => {}
            }
        }
    };

    // In this order: nothing a tab sends is taken in once it is over.
    let told = tokio::select! {
        biased;
        () = over => true,
        () = writer => false,
        () = reader => false,
    };
    conn.close();
    if told {
        let close = to_tab.send(Message::Close(None));
        let _ = tokio::time::timeout(CLOSE_WITHIN, close).await;
    }
    tracing::debug!("a tab left");
}

/// Sends one frame; false when the socket is over. A tab that takes in
/// nothing (the browser froze it, or its link died behind a proxy that keeps
/// its own) is given up once it was also silent for `patience`: what the
/// backend sends would pile up here meanwhile. It opens its streams again
/// when it is back.
async fn deliver(
    to_tab: &mut SplitSink<WebSocket, Message>,
    frame: Message,
    heard: &Mutex<Instant>,
    patience: Duration,
) -> bool {
    let began = Instant::now();
    let mut sending = std::pin::pin!(to_tab.send(frame));
    loop {
        let until = (*heard.lock().unwrap()).max(began) + patience;
        tokio::select! {
            sent = &mut sending => return sent.is_ok(),
            () = tokio::time::sleep_until(until) => {
                if (*heard.lock().unwrap()).max(began) + patience <= Instant::now() {
                    tracing::debug!("a tab takes in nothing: it is given up");
                    return false;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::Auth;
    use axum::{Router, routing::get};
    use dirac_core::{Backend, host::native::DirHost};
    use tokio_tungstenite::tungstenite;

    type Tab = tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>;

    /// A tab on a server of its own, which gives up one that reads nothing
    /// after `patience`, and what hears when the server let go of the tab.
    async fn tab(patience: Duration) -> (Arc<Server>, Tab, mpsc::UnboundedReceiver<()>) {
        tab_after(patience, |_, _| ()).await
    }

    /// [`tab`], whose socket opens once `first` was done with the server and
    /// the tab's session.
    async fn tab_after(
        patience: Duration,
        first: impl FnOnce(&Server, &str),
    ) -> (Arc<Server>, Tab, mpsc::UnboundedReceiver<()>) {
        let dir = std::env::temp_dir().join(format!("dirac-{}", dirac_core::util::random_id()));
        let host = Arc::new(DirHost::new(dir.join("data"), "Dirac test"));
        let backend = Backend::start(host.clone()).await.unwrap();
        let assets: crate::web::Assets =
            Arc::new(|path| (path == "index.html").then(|| b"<html><head></head></html>".to_vec()));
        let server = Server::for_tabs(backend, host, &dir.join("tabs"), 0, assets).unwrap();
        let session = server.auth.new_session();
        first(&server, &session);
        let (left, hears) = mpsc::unbounded_channel();
        let served = server.clone();
        let app = Router::new().route(
            "/",
            get(move |ws: WebSocketUpgrade| async move {
                ws.on_upgrade(move |socket| async move {
                    run(served, session, socket, patience).await;
                    let _ = left.send(());
                })
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await });
        let stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        // A browser takes a frame of any size.
        let any = tungstenite::protocol::WebSocketConfig::default()
            .max_message_size(None)
            .max_frame_size(None);
        let to = format!("ws://{addr}/");
        let (tab, _) = tokio_tungstenite::client_async_with_config(to, stream, Some(any))
            .await
            .unwrap();
        (server, tab, hears)
    }

    /// Has the server send the tab more than the connection takes in.
    async fn ask_much(tab: &mut Tab) {
        // Each is refused with its name.
        let name = "x".repeat(1 << 20);
        for id in 0..64 {
            let up = serde_json::json!({ "t": "req", "id": id, "method": name });
            tab.send(tungstenite::Message::text(up.to_string()))
                .await
                .unwrap();
        }
    }

    async fn let_go(hears: &mut mpsc::UnboundedReceiver<()>, within: Duration) -> bool {
        tokio::time::timeout(within, hears.recv()).await.is_ok()
    }

    /// A browser freezes a tab in the background, or the computer sleeps:
    /// nothing reads what the backend goes on sending. Kept, it would grow
    /// for as long as the link stands, which a proxy in between can keep
    /// open for good.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_tab_that_reads_nothing_is_given_up() {
        let (_server, mut tab, mut hears) = tab(Duration::from_secs(1)).await;
        ask_much(&mut tab).await;
        assert!(let_go(&mut hears, Duration::from_secs(10)).await);
    }

    /// One that only reads slowly says so with its pings, and stays.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_tab_that_is_slow_but_there_stays() {
        let (_server, mut tab, mut hears) = tab(Duration::from_secs(1)).await;
        ask_much(&mut tab).await;
        for _ in 0..15 {
            tab.send(tungstenite::Message::text("ping")).await.unwrap();
            assert!(!let_go(&mut hears, Duration::from_millis(200)).await);
        }
        let mut answered = 0;
        while answered < 64 {
            let message = tab.next().await.unwrap().unwrap();
            if let tungstenite::Message::Text(text) = message
                && text.as_str() != "pong"
            {
                let batch: Vec<Down> = serde_json::from_str(text.as_str()).unwrap();
                answered += batch.len();
            }
        }
    }

    /// A browser signs out in one tab while another of its tabs connects:
    /// that one closes too, whichever came first.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_tab_that_connects_as_its_browser_signs_out_is_let_go_of() {
        let sign_out = |server: &Server, session: &str| {
            let _ = server.auth.sign_out(session);
            let _ = server.signed_out.send(Auth::session_key(session));
        };
        let (_server, mut tab, mut hears) = tab_after(Duration::from_secs(600), sign_out).await;
        assert!(let_go(&mut hears, Duration::from_secs(5)).await);
        let closed = tab.next().await.unwrap().unwrap();
        assert!(closed.is_close(), "{closed}");
    }

    /// The server stops, or the app's tabs are turned off: a tab that reads
    /// nothing is let go of like any other.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_tab_that_reads_nothing_ends_with_the_server() {
        let (server, mut frozen, mut hears) = tab(Duration::from_secs(600)).await;
        ask_much(&mut frozen).await;
        assert!(!let_go(&mut hears, Duration::from_millis(500)).await);
        server.closing.send_replace(true);
        assert!(let_go(&mut hears, Duration::from_secs(10)).await);
    }
}
