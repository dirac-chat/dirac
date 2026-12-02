//! A stand-in for the UI: sends commands, opens streams and keeps a replica
//! of each, the way the real transport and replica store do.

#![allow(dead_code)]

use std::{collections::HashMap, path::PathBuf, sync::Arc, time::Duration};

use dirac_core::{
    Backend, Connection,
    host::native::DirHost,
    protocol::{BackendError, Command, Down, KeyedOp, ListOp, Shape, StreamDef, Up},
};
use serde::Deserialize;
use serde_json::Value;
use tokio::sync::mpsc;

/// How long anything may take before a test gives up on it.
pub const PATIENCE: Duration = Duration::from_secs(60);

#[derive(Clone, Deserialize)]
pub struct TestAccount {
    pub user: String,
    pub password: String,
}

/// The homeserver and accounts to test against, from the environment. `None`
/// when they are not set, in which case the live tests do nothing.
pub fn live() -> Option<(String, Vec<TestAccount>)> {
    // What the backend and the SDK log, with `RUST_LOG` set.
    if std::env::var_os("RUST_LOG").is_some() {
        let _ = tracing_subscriber::fmt()
            .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
            .with_test_writer()
            .try_init();
    }
    let homeserver = std::env::var("DIRAC_TEST_HOMESERVER").ok()?;
    let accounts = std::env::var("DIRAC_TEST_ACCOUNTS").ok()?;
    let accounts = serde_json::from_str(&accounts)
        .expect("DIRAC_TEST_ACCOUNTS is a JSON array of {user, password}");
    Some((homeserver, accounts))
}

pub fn data_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "dirac-test-{name}-{}",
        dirac_core::util::random_id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

pub async fn start(dir: &PathBuf) -> Backend {
    start_with_host(dir).await.0
}

/// Starts a backend and also returns its host, for handing it files.
pub async fn start_with_host(dir: &PathBuf) -> (Backend, Arc<DirHost>) {
    let host = Arc::new(DirHost::new(dir, "Dirac test"));
    let backend = Backend::start(host.clone()).await.expect("backend starts");
    (backend, host)
}

/// The state of one open stream.
#[derive(Debug, Default)]
pub struct Replica {
    pub value: Value,
    /// Every snapshot of a value stream, oldest first: one whose snapshots
    /// are deliveries of their own needs all of them.
    pub values: Vec<Value>,
    pub list: Vec<Value>,
    pub keyed: HashMap<String, Value>,
    pub snapshots: u32,
    pub ended: Option<BackendError>,
    next_seq: u32,
}

pub struct Ui {
    backend: Backend,
    conn: Arc<Connection>,
    incoming: mpsc::UnboundedReceiver<Down>,
    next_id: u32,
    subs: HashMap<u32, (Shape, Replica)>,
    results: HashMap<u32, Result<Value, BackendError>>,
    pub events: Vec<(Option<String>, String, Value)>,
}

impl Ui {
    pub fn connect(backend: &Backend) -> Self {
        let (tx, incoming) = mpsc::unbounded_channel();
        let conn = backend.connect(Arc::new(move |down| {
            let _ = tx.send(down);
        }));
        Self {
            backend: backend.clone(),
            conn,
            incoming,
            next_id: 1,
            subs: HashMap::new(),
            results: HashMap::new(),
            events: Vec::new(),
        }
    }

    fn id(&mut self) -> u32 {
        self.next_id += 1;
        self.next_id
    }

    fn apply(&mut self, down: Down) {
        match down {
            Down::Res {
                id,
                ok,
                result,
                error,
            } => {
                let result = if ok {
                    Ok(result.unwrap_or(Value::Null))
                } else {
                    Err(error.expect("an error"))
                };
                self.results.insert(id, result);
            }
            Down::Snap { sub, seq, data } => {
                let Some((shape, replica)) = self.subs.get_mut(&sub) else {
                    return;
                };
                assert_eq!(seq, replica.next_seq, "stream {sub} skipped a message");
                replica.next_seq += 1;
                replica.snapshots += 1;
                match shape {
                    Shape::Value => {
                        replica.values.push(data.clone());
                        replica.value = data;
                    }
                    Shape::List => replica.list = serde_json::from_value(data).unwrap(),
                    Shape::Keyed { key } => {
                        let items: Vec<Value> = serde_json::from_value(data).unwrap();
                        replica.keyed = items
                            .into_iter()
                            .map(|item| (item[*key].as_str().expect("a key").to_owned(), item))
                            .collect();
                    }
                }
            }
            Down::Diff { sub, seq, ops } => {
                let Some((shape, replica)) = self.subs.get_mut(&sub) else {
                    return;
                };
                assert_eq!(seq, replica.next_seq, "stream {sub} skipped a message");
                replica.next_seq += 1;
                for op in ops {
                    match shape {
                        Shape::Value => panic!("a value stream sent a diff"),
                        Shape::List => serde_json::from_value::<ListOp<Value>>(op)
                            .unwrap()
                            .apply(&mut replica.list),
                        Shape::Keyed { key } => match serde_json::from_value::<KeyedOp<Value>>(op)
                            .unwrap()
                        {
                            KeyedOp::Upsert { value } => {
                                replica
                                    .keyed
                                    .insert(value[*key].as_str().expect("a key").to_owned(), value);
                            }
                            KeyedOp::Remove { key } => {
                                replica.keyed.remove(&key);
                            }
                        },
                    }
                }
            }
            Down::End { sub, error } => {
                if let Some((_, replica)) = self.subs.get_mut(&sub) {
                    replica.ended = Some(error);
                }
            }
            Down::Event {
                account,
                kind,
                data,
            } => self.events.push((account, kind, data)),
            Down::Ask { .. } => {}
        }
    }

    /// Takes in messages until `done` says so.
    pub async fn until<T>(
        &mut self,
        what: &str,
        mut done: impl FnMut(&mut Self) -> Option<T>,
    ) -> T {
        let deadline = tokio::time::Instant::now() + PATIENCE;
        loop {
            if let Some(value) = done(self) {
                return value;
            }
            match tokio::time::timeout_at(deadline, self.incoming.recv()).await {
                Ok(Some(down)) => self.apply(down),
                Ok(None) => panic!("the backend went away while waiting for: {what}"),
                Err(_) => panic!("timed out waiting for: {what}"),
            }
        }
    }

    pub async fn try_request<C: Command>(
        &mut self,
        account: Option<&str>,
        params: C::Params,
    ) -> Result<C::Result, BackendError> {
        let id = self.id();
        self.backend.handle(
            &self.conn,
            Up::Req {
                id,
                account: account.map(str::to_owned),
                method: C::NAME.to_owned(),
                params: serde_json::to_value(params).unwrap(),
            },
        );
        let result = self.until(C::NAME, |ui| ui.results.remove(&id)).await;
        result.map(|value| serde_json::from_value(value).expect("the result has the declared type"))
    }

    pub async fn request<C: Command>(
        &mut self,
        account: Option<&str>,
        params: C::Params,
    ) -> C::Result {
        match self.try_request::<C>(account, params).await {
            Ok(result) => result,
            Err(error) => panic!("{} failed: {error}", C::NAME),
        }
    }

    /// Opens a stream and waits for its snapshot.
    pub async fn subscribe<S: StreamDef>(
        &mut self,
        account: Option<&str>,
        params: S::Params,
    ) -> u32 {
        let id = self.id();
        self.subs.insert(id, (S::SHAPE, Replica::default()));
        self.backend.handle(
            &self.conn,
            Up::Sub {
                id,
                account: account.map(str::to_owned),
                stream: S::NAME.to_owned(),
                params: serde_json::to_value(params).unwrap(),
            },
        );
        self.until(S::NAME, |ui| {
            let replica = &ui.subs[&id].1;
            if let Some(error) = &replica.ended {
                panic!("{} ended: {error}", S::NAME);
            }
            (replica.snapshots > 0).then_some(())
        })
        .await;
        id
    }

    pub fn unsubscribe(&mut self, id: u32) {
        self.subs.remove(&id);
        self.backend.handle(&self.conn, Up::Unsub { id });
    }

    pub fn replica(&self, id: u32) -> &Replica {
        &self.subs[&id].1
    }

    /// Waits until the stream's replica satisfies `check`.
    pub async fn wait<T>(
        &mut self,
        id: u32,
        what: &str,
        check: impl Fn(&Replica) -> Option<T>,
    ) -> T {
        self.until(what, |ui| {
            let replica = &ui.subs[&id].1;
            if let Some(error) = &replica.ended {
                panic!("the stream ended while waiting for {what}: {error}");
            }
            check(replica)
        })
        .await
    }
}
