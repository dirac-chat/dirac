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
    /// The questions put to this UI that wait for an answer, by ID.
    asks: Mutex<HashMap<u32, oneshot::Sender<Value>>>,
    next_ask: AtomicU32,
}

impl Connection {
    pub fn new(sink: Sink) -> Arc<Self> {
        Arc::new(Self {
            sink,
            subs: Mutex::new(HashMap::new()),
            asks: Mutex::new(HashMap::new()),
            next_ask: AtomicU32::new(1),
        })
    }

    /// Takes in the UI's answer to a question.
    pub fn answer(&self, id: u32, result: Value) {
        if let Some(waiting) = self.asks.lock().unwrap().remove(&id) {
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
    /// given up.
    pub fn close(&self) {
        for (_, task) in self.subs.lock().unwrap().drain() {
            task.abort();
        }
        self.asks.lock().unwrap().clear();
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
        if self.conn.asks.lock().unwrap().remove(&self.id).is_some() {
            self.conn.send(Down::Unask { id: self.id });
        }
    }
}

impl Asker {
    pub fn new(conn: Arc<Connection>, req: u32) -> Self {
        Self { conn, req }
    }

    /// Asks the user and waits for the answer. Fails `cancelled` when the
    /// user gave up, or the UI went away. Dropping the future withdraws the
    /// question.
    pub async fn ask<A: AskDef>(&self, data: &A::Data) -> Result<A::Answer, BackendError> {
        let data = to_json(data)?;
        let id = self.conn.next_ask.fetch_add(1, Ordering::Relaxed);
        let (answer, answered) = oneshot::channel();
        self.conn.asks.lock().unwrap().insert(id, answer);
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
        let given_up = || BackendError::new(ErrorCode::Cancelled, "the user gave up");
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
