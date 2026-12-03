//! Connections and subscriptions. A connection is one UI: a browser tab, a
//! window of the desktop app, a socket of the bouncer. Each has its own
//! request IDs and its own open streams over the shared backend.

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, Ordering},
    },
};

use dirac_protocol::{BackendError, Down, ErrorCode, ask::AskDef};
use matrix_sdk::executor::JoinHandle;
use serde::Serialize;
use serde_json::Value;
use tokio::sync::oneshot;

/// Delivers a message to the UI. Must not block.
#[cfg(not(target_family = "wasm"))]
pub type Sink = Arc<dyn Fn(Down) + Send + Sync>;
#[cfg(target_family = "wasm")]
pub type Sink = Arc<dyn Fn(Down)>;

pub struct Connection {
    sink: Sink,
    subs: Mutex<HashMap<u32, JoinHandle<()>>>,
    /// The questions put to this UI that wait for an answer, by ID. None
    /// once the connection is closed: nobody can answer any more, and a
    /// question asked then fails at once.
    asks: Mutex<Option<HashMap<u32, oneshot::Sender<Value>>>>,
    next_ask: AtomicU32,
}

impl Connection {
    pub fn new(sink: Sink) -> Arc<Self> {
        Arc::new(Self {
            sink,
            subs: Mutex::new(HashMap::new()),
            asks: Mutex::new(Some(HashMap::new())),
            next_ask: AtomicU32::new(1),
        })
    }

    /// Takes in the UI's answer to a question.
    pub fn answer(&self, id: u32, result: Value) {
        let waiting = self
            .asks
            .lock()
            .unwrap()
            .as_mut()
            .and_then(|asks| asks.remove(&id));
        if let Some(waiting) = waiting {
            let _ = waiting.send(result);
        }
    }

    pub fn send(&self, down: Down) {
        (self.sink)(down);
    }

    pub fn respond<T: Serialize>(&self, id: u32, result: Result<T, BackendError>) {
        let down = match result.and_then(|value| to_json(&value)) {
            Ok(value) => Down::ok(id, value),
            Err(error) => Down::err(id, error),
        };
        self.send(down);
    }

    /// Registers the task that feeds a subscription. A subscription ID that
    /// is still open is replaced.
    pub fn add_sub(&self, id: u32, task: JoinHandle<()>) {
        if let Some(old) = self.subs.lock().unwrap().insert(id, task) {
            old.abort();
        }
    }

    pub fn remove_sub(&self, id: u32) {
        if let Some(task) = self.subs.lock().unwrap().remove(&id) {
            task.abort();
        }
    }

    /// Closes every stream, when the UI went away. Questions still open are
    /// given up, and so is any a command asks from now on: the commands
    /// waiting on them fail `cancelled` and let go of what they hold.
    pub fn close(&self) {
        for (_, task) in self.subs.lock().unwrap().drain() {
            task.abort();
        }
        // Dropping the senders wakes every command waiting for an answer.
        self.asks.lock().unwrap().take();
    }

    /// Whether the UI went away.
    pub fn is_closed(&self) -> bool {
        self.asks.lock().unwrap().is_none()
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.close();
    }
}

/// Puts questions to the user on behalf of one command, through the UI that
/// sent it (see `dirac_protocol::ask`).
#[derive(Clone)]
pub struct Asker {
    conn: Arc<Connection>,
    req: u32,
}

/// Withdraws a question whose answer is no longer awaited.
struct Asked<'a> {
    conn: &'a Connection,
    id: u32,
}

impl Drop for Asked<'_> {
    fn drop(&mut self) {
        let asked = self
            .conn
            .asks
            .lock()
            .unwrap()
            .as_mut()
            .and_then(|asks| asks.remove(&self.id));
        if asked.is_some() {
            self.conn.send(Down::Unask { id: self.id });
        }
    }
}

impl Asker {
    pub fn new(conn: Arc<Connection>, req: u32) -> Self {
        Self { conn, req }
    }

    /// The connection that asked.
    pub fn connection(&self) -> &Arc<Connection> {
        &self.conn
    }

    /// Asks the user and waits for the answer. Fails `cancelled` when the
    /// user gave up, or the UI went away. Dropping the future withdraws the
    /// question.
    pub async fn ask<A: AskDef>(&self, data: &A::Data) -> Result<A::Answer, BackendError> {
        let data = to_json(data)?;
        let given_up = || BackendError::new(ErrorCode::Cancelled, "the user gave up");
        let id = self.conn.next_ask.fetch_add(1, Ordering::Relaxed);
        let (answer, answered) = oneshot::channel();
        // Checked and recorded under one lock with `close`, so a question is
        // either open when the connection closes, and given up with it, or
        // asked after, and refused here.
        match self.conn.asks.lock().unwrap().as_mut() {
            Some(asks) => asks.insert(id, answer),
            None => return Err(given_up()),
        };
        let asked = Asked {
            conn: &self.conn,
            id,
        };
        self.conn.send(Down::Ask {
            id,
            req: self.req,
            kind: A::KIND,
            data,
        });
        let result = answered.await.map_err(|_| given_up())?;
        drop(asked);
        if result.is_null() {
            return Err(given_up());
        }
        serde_json::from_value(result)
            .map_err(|e| BackendError::bad_request(format!("an answer that does not fit: {e}")))
    }
}

pub fn to_json<T: Serialize>(value: &T) -> Result<Value, BackendError> {
    serde_json::to_value(value).map_err(|e| BackendError::internal(format!("serializing: {e}")))
}

/// Sends the messages of one subscription, numbering them so the UI can tell
/// when it missed one.
pub struct Emitter {
    conn: Arc<Connection>,
    sub: u32,
    seq: AtomicU32,
}

impl Emitter {
    pub fn new(conn: Arc<Connection>, sub: u32) -> Self {
        Self {
            conn,
            sub,
            seq: AtomicU32::new(0),
        }
    }

    /// The connection the stream goes to.
    pub fn connection(&self) -> Arc<Connection> {
        self.conn.clone()
    }

    fn next_seq(&self) -> u32 {
        self.seq.fetch_add(1, Ordering::Relaxed)
    }

    pub fn snap<T: Serialize>(&self, data: &T) {
        match to_json(data) {
            Ok(data) => self.conn.send(Down::Snap {
                sub: self.sub,
                seq: self.next_seq(),
                data,
            }),
            Err(error) => self.end(error),
        }
    }

    pub fn diff<T: Serialize>(&self, ops: &[T]) {
        if ops.is_empty() {
            return;
        }
        let ops: Result<Vec<Value>, _> = ops.iter().map(to_json).collect();
        match ops {
            Ok(ops) => self.conn.send(Down::Diff {
                sub: self.sub,
                seq: self.next_seq(),
                ops,
            }),
            Err(error) => self.end(error),
        }
    }

    pub fn end(&self, error: BackendError) {
        self.conn.send(Down::End {
            sub: self.sub,
            error,
        });
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use dirac_protocol::ask::{UiaAnswer, UiaAsk, UiaQuestion};

    use super::*;

    fn connection() -> (Arc<Connection>, tokio::sync::mpsc::UnboundedReceiver<Down>) {
        let (sent, received) = tokio::sync::mpsc::unbounded_channel();
        let conn = Connection::new(Arc::new(move |down| {
            let _ = sent.send(down);
        }));
        (conn, received)
    }

    #[tokio::test]
    async fn a_question_asked_after_the_ui_went_away_fails_at_once() {
        let (conn, mut received) = connection();
        conn.close();
        let asker = Asker::new(conn.clone(), 7);
        let question = UiaAsk::default();
        let asked =
            tokio::time::timeout(Duration::from_secs(5), asker.ask::<UiaQuestion>(&question))
                .await
                .expect("the question waits for a UI that is gone");
        assert_eq!(asked.unwrap_err().code, ErrorCode::Cancelled);
        // Nothing was put to a UI that is not there.
        assert!(received.try_recv().is_err());
    }

    #[tokio::test]
    async fn a_question_open_when_the_ui_goes_away_is_given_up() {
        let (conn, mut received) = connection();
        let asker = Asker::new(conn.clone(), 7);
        let question = UiaAsk::default();
        let asking = asker.ask::<UiaQuestion>(&question);
        let closing = async {
            let Some(Down::Ask { .. }) = received.recv().await else {
                panic!("expected a question");
            };
            conn.close();
        };
        let (asked, ()) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(asking, closing)
        })
        .await
        .expect("the question was not given up");
        assert_eq!(asked.unwrap_err().code, ErrorCode::Cancelled);
    }

    #[tokio::test]
    async fn an_answer_reaches_its_question_once() {
        let (conn, mut received) = connection();
        let asker = Asker::new(conn.clone(), 7);
        let question = UiaAsk::default();
        let asking = asker.ask::<UiaQuestion>(&question);
        let answering = async {
            let Some(Down::Ask { id, req, .. }) = received.recv().await else {
                panic!("expected a question");
            };
            assert_eq!(req, 7);
            conn.answer(id, serde_json::json!({ "stage": "m.login.dummy" }));
            // A second answer finds nothing waiting.
            conn.answer(id, serde_json::json!({ "stage": "m.login.terms" }));
        };
        let (asked, ()) = tokio::join!(asking, answering);
        assert_eq!(asked.unwrap(), UiaAnswer::Dummy);
    }
}
