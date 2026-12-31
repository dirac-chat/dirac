//! A stand-in for the UI: sends commands, opens streams and keeps a replica
//! of each, the way the real transport and replica store do.

#![allow(dead_code)]

pub mod link;
pub mod stack;
pub mod tokio;

use std::{collections::HashMap, path::PathBuf, sync::Arc, time::Duration};

use dirac_core::{
    Backend, Connection,
    host::{Host, MediaSession, native::DirHost},
    protocol::{
        AskKind, BackendError, Capability, Command, Down, ErrorCode, HostKind, KeyedOp, ListOp,
        RoomCreate, Shape, StreamDef, Up,
    },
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

/// The files under `dir` this process holds open (only Linux lists them;
/// elsewhere none).
fn open_under(dir: &std::path::Path) -> Vec<PathBuf> {
    if !cfg!(target_os = "linux") {
        return Vec::new();
    }
    std::fs::read_dir("/proc/self/fd")
        .expect("the process's open files are readable in /proc/self/fd")
        .map(|fd| fd.expect("an open file of the process"))
        .filter_map(|fd| std::fs::read_link(fd.path()).ok())
        .filter(|target| target.starts_with(dir))
        .collect()
}

/// Waits until this process holds no file under `dir` open, and fails if it
/// still does after a few seconds: an account that stopped (logged out, or
/// its backend shut down and dropped) closes its stores a moment after. Only
/// Linux lists what a process holds open; elsewhere this checks nothing.
pub async fn assert_closed(dir: &std::path::Path, what: &str) {
    if !cfg!(target_os = "linux") {
        eprintln!("{what}: open files not checked (only on Linux)");
        return;
    }
    let started = std::time::Instant::now();
    loop {
        let held = open_under(dir);
        if held.is_empty() {
            return;
        }
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "{what}: {} files are still open, among them {:?}",
            held.len(),
            &held[..held.len().min(3)]
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// Before a backend starts on `dir`: waits, at most 10 seconds and without
/// failing, until the one that ran on it before has closed its stores. A
/// backend shut down and dropped closes them a moment after, and one started
/// on them before finds the old one's lease and fails its first reads ("the
/// lock couldn't be obtained", 2026-12-19). An app that starts again is a new
/// process, whose files the old one no longer holds.
pub async fn wait_closed(dir: &std::path::Path) {
    let started = std::time::Instant::now();
    while !open_under(dir).is_empty() {
        if started.elapsed() >= Duration::from_secs(10) {
            eprintln!(
                "{}: still open 10 s after the last backend on it; starting anyway",
                dir.display()
            );
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// One run of the app, whose process ends with it: on a runtime of its own,
/// with which everything it leaves under way ends. `Backend::shutdown` alone
/// ends no command, and one that is tried again and again would go through
/// in the middle of the next run.
pub async fn one_run<T, F>(run: impl FnOnce() -> F + Send + 'static) -> T
where
    T: Send + 'static,
    F: Future<Output = T>,
{
    let (done, output) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .stack_size(dirac_core::runtime::THREAD_STACK)
        .spawn(move || {
            let runtime = dirac_core::runtime::builder(stack::worker_stack())
                .build()
                .expect("a runtime");
            let output = runtime.block_on(run());
            runtime.shutdown_timeout(Duration::from_secs(10));
            let _ = done.send(output);
        })
        .expect("the run's thread starts");
    output.await.expect("the run comes to its end")
}

pub async fn start(dir: &PathBuf) -> Backend {
    start_with_host(dir).await.0
}

/// Starts a backend that opens its stores alone, as the desktop, Android and
/// server apps do: a test of how long something takes measures no lease
/// between processes, which costs a store write for each look.
pub async fn start_alone(dir: &PathBuf) -> Backend {
    wait_closed(dir).await;
    let host = Arc::new(DirHost::new(dir, "Dirac test"));
    host.take_root_lock(Duration::ZERO)
        .expect("nobody else on the directory");
    Backend::start(host).await.expect("backend starts")
}

/// Starts a backend whose accounts turn idle this long after the last input
/// in a window (`Host::idle_after`).
pub async fn start_idle_after(dir: &PathBuf, idle_after: Duration) -> Backend {
    wait_closed(dir).await;
    let host = Arc::new(DirHost::new(dir, "Dirac test").with_idle_after(idle_after));
    Backend::start(host).await.expect("backend starts")
}

/// Starts a backend and also returns its host, for handing it files.
pub async fn start_with_host(dir: &PathBuf) -> (Backend, Arc<DirHost>) {
    wait_closed(dir).await;
    let host = Arc::new(DirHost::new(dir, "Dirac test"));
    let backend = Backend::start(host.clone()).await.expect("backend starts");
    (backend, host)
}

/// A host on a directory that holds back the answer to the first read of a
/// key with a given prefix until the test lets it go on, so that the test
/// can act while the backend waits there. The answer is what the key held
/// when it was read, as a read that took its time would give.
pub struct HeldHost {
    dir: DirHost,
    prefix: String,
    reached: tokio::sync::watch::Sender<bool>,
    released: tokio::sync::watch::Sender<bool>,
    /// With `hold_saves`: saves of keys under `prefix` are held, once armed,
    /// instead of loads.
    saves: bool,
    armed: std::sync::atomic::AtomicBool,
    /// With `hold_saves_after`: how many saves under `prefix` still pass
    /// before the next one is held.
    skip: std::sync::atomic::AtomicUsize,
}

impl HeldHost {
    pub fn new(dir: &PathBuf, prefix: impl Into<String>) -> Arc<Self> {
        Arc::new(Self {
            dir: DirHost::new(dir, "Dirac test"),
            prefix: prefix.into(),
            reached: tokio::sync::watch::channel(false).0,
            released: tokio::sync::watch::channel(false).0,
            saves: false,
            armed: std::sync::atomic::AtomicBool::new(true),
            skip: std::sync::atomic::AtomicUsize::new(0),
        })
    }

    /// A host that holds the first save of a key under `prefix` made after
    /// `arm`, until `release`; loads go through.
    pub fn hold_saves(dir: &PathBuf, prefix: impl Into<String>) -> Arc<Self> {
        Arc::new(Self {
            dir: DirHost::new(dir, "Dirac test"),
            prefix: prefix.into(),
            reached: tokio::sync::watch::channel(false).0,
            released: tokio::sync::watch::channel(false).0,
            saves: true,
            armed: std::sync::atomic::AtomicBool::new(false),
            skip: std::sync::atomic::AtomicUsize::new(0),
        })
    }

    /// `hold_saves`, armed, letting the first `skip` saves under `prefix`
    /// pass and holding the one after them.
    pub fn hold_saves_after(dir: &PathBuf, prefix: impl Into<String>, skip: usize) -> Arc<Self> {
        let host = Self::hold_saves(dir, prefix);
        host.skip.store(skip, std::sync::atomic::Ordering::SeqCst);
        host.arm();
        host
    }

    /// From here, the next save under the prefix is held.
    pub fn arm(&self) {
        self.armed.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    async fn hold(&self, key: &str) {
        if key.starts_with(&self.prefix)
            && self.armed.load(std::sync::atomic::Ordering::SeqCst)
            && !*self.reached.borrow()
            && self
                .skip
                .try_update(
                    std::sync::atomic::Ordering::SeqCst,
                    std::sync::atomic::Ordering::SeqCst,
                    |left| left.checked_sub(1),
                )
                .is_err()
        {
            self.reached.send_replace(true);
            let mut released = self.released.subscribe();
            let _ = released.wait_for(|released| *released).await;
        }
    }

    /// Waits until the backend is held.
    pub async fn reached(&self) {
        let mut reached = self.reached.subscribe();
        reached
            .wait_for(|reached| *reached)
            .await
            .expect("the host is there");
    }

    /// Lets the backend go on.
    pub fn release(&self) {
        self.released.send_replace(true);
    }
}

#[matrix_sdk::async_trait]
impl Host for HeldHost {
    fn kind(&self) -> HostKind {
        self.dir.kind()
    }

    fn capabilities(&self) -> Vec<Capability> {
        self.dir.capabilities()
    }

    fn device_name(&self) -> String {
        self.dir.device_name()
    }

    fn store_location(&self, slot: &str, stores: dirac_core::host::Stores<'_>) -> String {
        self.dir.store_location(slot, stores)
    }

    async fn delete_stores(
        &self,
        slot: &str,
        keep: Option<dirac_core::host::Stores<'_>>,
    ) -> Result<(), String> {
        self.dir.delete_stores(slot, keep).await
    }

    async fn delete_login_stores(
        &self,
        slot: &str,
        stores: dirac_core::host::Stores<'_>,
    ) -> Result<(), String> {
        self.dir.delete_login_stores(slot, stores).await
    }

    async fn load(&self, key: &str) -> Result<Option<String>, String> {
        let value = self.dir.load(key).await;
        if !self.saves {
            self.hold(key).await;
        }
        value
    }

    async fn save(&self, key: &str, value: &str) -> Result<(), String> {
        if self.saves {
            self.hold(key).await;
        }
        self.dir.save(key, value).await
    }

    async fn remove(&self, key: &str) -> Result<(), String> {
        self.dir.remove(key).await
    }

    async fn set_media_session(
        &self,
        slot: &str,
        sign_in: Option<&str>,
        session: Option<MediaSession>,
    ) -> Result<(), String> {
        self.dir.set_media_session(slot, sign_in, session).await
    }

    async fn take_file(&self, id: &str) -> Option<Vec<u8>> {
        self.dir.take_file(id).await
    }

    fn open_url(&self, url: &str) -> Result<(), String> {
        self.dir.open_url(url)
    }

    fn proxy(&self) -> Option<String> {
        self.dir.proxy()
    }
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
    /// Every value a keyed stream upserted, in order, for a test that cares
    /// about the steps on the way and not only where they ended.
    pub upserts: Vec<Value>,
    pub snapshots: u32,
    /// How many of the snapshots were partial.
    pub partials: u32,
    /// Whether a complete snapshot came.
    pub complete: bool,
    /// How many times a list stream was cleared or reset after its snapshot:
    /// what is shown went and came again.
    pub cleared: u32,
    pub ended: Option<BackendError>,
    next_seq: u32,
}

impl Replica {
    /// A keyed stream's replica that holds what an earlier subscription
    /// showed, for `Ui::subscribe_holding`.
    pub fn holding(keyed: HashMap<String, Value>) -> Self {
        Self {
            keyed,
            ..Self::default()
        }
    }

    /// A value stream's replica that holds what an earlier subscription
    /// showed, for `Ui::subscribe_holding`.
    pub fn holding_value(value: Value) -> Self {
        Self {
            value,
            ..Self::default()
        }
    }
}

pub struct Ui {
    backend: Backend,
    conn: Arc<Connection>,
    incoming: mpsc::UnboundedReceiver<Down>,
    next_id: u32,
    subs: HashMap<u32, (Shape, Replica)>,
    results: HashMap<u32, Result<Value, BackendError>>,
    pub events: Vec<(Option<String>, String, Value)>,
    /// Questions not answered yet: (ask ID, request ID, kind, data).
    asks: Vec<(u32, u32, AskKind, Value)>,
    /// Questions the backend withdrew.
    pub unasked: Vec<u32>,
    /// The rooms accounts made here: (account, room ID, when).
    made: Vec<(String, String, tokio::time::Instant)>,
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
            asks: Vec::new(),
            unasked: Vec::new(),
            made: Vec::new(),
        }
    }

    /// The window closes, as the hosts say it.
    pub fn close(self) {
        self.conn.close();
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
            Down::Snap {
                sub,
                seq,
                data,
                partial,
            } => {
                let Some((shape, replica)) = self.subs.get_mut(&sub) else {
                    return;
                };
                assert_eq!(seq, replica.next_seq, "stream {sub} skipped a message");
                replica.next_seq += 1;
                // As the web client's replica: a partial snapshot adds and
                // updates, and never takes away what is held.
                // What an earlier subscription left counts as held too
                // (`subscribe_holding`).
                let held = replica.snapshots > 0 || !replica.value.is_null();
                replica.snapshots += 1;
                if partial {
                    replica.partials += 1;
                } else {
                    replica.complete = true;
                }
                match shape {
                    Shape::Value => {
                        replica.values.push(data.clone());
                        if !(partial && held) {
                            replica.value = data;
                        }
                    }
                    Shape::List => {
                        assert!(!partial, "a list stream sent a partial snapshot");
                        replica.list = serde_json::from_value(data).unwrap();
                    }
                    Shape::Keyed { key } => {
                        let items: Vec<Value> = serde_json::from_value(data).unwrap();
                        let items = items
                            .into_iter()
                            .map(|item| (item[*key].as_str().expect("a key").to_owned(), item));
                        if partial {
                            replica.keyed.extend(items);
                        } else {
                            replica.keyed = items.collect();
                        }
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
                        Shape::List => {
                            let op = serde_json::from_value::<ListOp<Value>>(op).unwrap();
                            if matches!(op, ListOp::Clear | ListOp::Reset { .. }) {
                                replica.cleared += 1;
                            }
                            op.apply(&mut replica.list)
                        }
                        Shape::Keyed { key } => match serde_json::from_value::<KeyedOp<Value>>(op)
                            .unwrap()
                        {
                            KeyedOp::Upsert { value } => {
                                replica.upserts.push(value.clone());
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
            Down::Ask {
                id,
                req,
                kind,
                data,
            } => self.asks.push((id, req, kind, data)),
            Down::Unask { id } => {
                self.asks.retain(|ask| ask.0 != id);
                self.unasked.push(id);
            }
            // A command still at work: the tests wait by their own bounds.
            Down::Working { .. } => {}
        }
    }

    /// Takes in the next message, if one comes within `within`. False when
    /// none came.
    pub async fn pump(&mut self, within: Duration) -> bool {
        match tokio::time::timeout(within, self.incoming.recv()).await {
            Ok(Some(down)) => {
                self.apply(down);
                true
            }
            Ok(None) => panic!("the backend went away"),
            Err(_) => false,
        }
    }

    /// Takes in what comes for this long.
    pub async fn pump_for(&mut self, time: Duration) {
        let until = tokio::time::Instant::now() + time;
        while tokio::time::Instant::now() < until {
            self.pump(Duration::from_millis(50)).await;
        }
    }

    /// Takes in messages until `done` says so.
    pub async fn until<T>(&mut self, what: &str, done: impl FnMut(&mut Self) -> Option<T>) -> T {
        self.until_within(PATIENCE, what, done).await
    }

    /// [`Ui::until`], for something that takes longer than `PATIENCE`.
    pub async fn until_within<T>(
        &mut self,
        patience: Duration,
        what: &str,
        done: impl FnMut(&mut Self) -> Option<T>,
    ) -> T {
        match self.done_within(patience, what, done).await {
            Some(value) => value,
            None => panic!("timed out waiting for: {what}"),
        }
    }

    /// What `done` gives, or `None` when it gave nothing within `patience`.
    pub async fn done_within<T>(
        &mut self,
        patience: Duration,
        what: &str,
        mut done: impl FnMut(&mut Self) -> Option<T>,
    ) -> Option<T> {
        let deadline = tokio::time::Instant::now() + patience;
        loop {
            if let Some(value) = done(self) {
                return Some(value);
            }
            // Looked at again at least every 100 ms: what `done` asks about
            // can change with no message from the backend (a proxy saw a
            // request, which the backend tells nothing of until it ends).
            let next = deadline.min(tokio::time::Instant::now() + Duration::from_millis(100));
            match tokio::time::timeout_at(next, self.incoming.recv()).await {
                Ok(Some(down)) => self.apply(down),
                Ok(None) => panic!("the backend went away while waiting for: {what}"),
                Err(_) if next < deadline => {}
                // Looked at once more: what it asks about may have come in
                // the last 100 ms.
                Err(_) => return done(self),
            }
        }
    }

    /// Sends a command and waits for its result. A question it asks is
    /// answered `null`: the user gives up.
    pub async fn try_request<C: Command>(
        &mut self,
        account: Option<&str>,
        params: C::Params,
    ) -> Result<C::Result, BackendError> {
        self.try_request_answering::<C>(account, params, |_, _| Value::Null)
            .await
    }

    /// Sends a command without waiting for its answer, which `answer` waits
    /// for, so that other commands can go meanwhile.
    pub fn start<C: Command>(&mut self, account: Option<&str>, params: C::Params) -> u32 {
        let id = self.id();
        self.backend.handle(
            &self.conn,
            Up::Req {
                id,
                account: account.map(str::to_owned),
                sign_in: None,
                method: C::NAME.to_owned(),
                params: serde_json::to_value(params).unwrap(),
            },
        );
        id
    }

    /// Whether the command `start` sent has been answered.
    pub fn answered(&self, id: u32) -> bool {
        self.results.contains_key(&id)
    }

    /// The answer to a command `start` sent.
    pub async fn answer<C: Command>(&mut self, id: u32) -> Result<C::Result, BackendError> {
        let result = self.until(C::NAME, |ui| ui.results.remove(&id)).await;
        result.map(|value| serde_json::from_value(value).expect("the result has the declared type"))
    }

    /// Sends a command and waits for its result, answering each question
    /// it asks with what `answer` makes of it.
    pub async fn try_request_answering<C: Command>(
        &mut self,
        account: Option<&str>,
        params: C::Params,
        answer: impl FnMut(AskKind, &Value) -> Value,
    ) -> Result<C::Result, BackendError> {
        let params = serde_json::to_value(params).unwrap();
        self.try_value::<C>(account, params, answer).await
    }

    async fn try_value<C: Command>(
        &mut self,
        account: Option<&str>,
        params: Value,
        mut answer: impl FnMut(AskKind, &Value) -> Value,
    ) -> Result<C::Result, BackendError> {
        enum Next {
            Done(Result<Value, BackendError>),
            Asked(u32, AskKind, Value),
        }
        let id = self.id();
        self.backend.handle(
            &self.conn,
            Up::Req {
                id,
                account: account.map(str::to_owned),
                sign_in: None,
                method: C::NAME.to_owned(),
                params,
            },
        );
        loop {
            let next = self
                .until(C::NAME, |ui| {
                    if let Some(result) = ui.results.remove(&id) {
                        return Some(Next::Done(result));
                    }
                    let asked = ui.asks.iter().position(|ask| ask.1 == id)?;
                    let (ask, _, kind, data) = ui.asks.remove(asked);
                    Some(Next::Asked(ask, kind, data))
                })
                .await;
            match next {
                Next::Done(result) => {
                    if C::NAME == RoomCreate::NAME
                        && let Ok(value) = &result
                        && let (Some(account), Some(room_id)) = (account, value["roomId"].as_str())
                    {
                        let now = tokio::time::Instant::now();
                        self.made
                            .push((account.to_owned(), room_id.to_owned(), now));
                    }
                    return result.map(|value| {
                        serde_json::from_value(value).expect("the result has the declared type")
                    });
                }
                Next::Asked(ask, kind, data) => {
                    let result = answer(kind, &data);
                    self.backend
                        .handle(&self.conn, Up::Answer { id: ask, result });
                }
            }
        }
    }

    /// [`Ui::try_request`], which must succeed. In a room the account has just
    /// made it is asked again until the account's sync has brought the room
    /// ([`Ui::not_here_yet`]).
    pub async fn request<C: Command>(
        &mut self,
        account: Option<&str>,
        params: C::Params,
    ) -> C::Result {
        let params = serde_json::to_value(params).unwrap();
        loop {
            match self
                .try_value::<C>(account, params.clone(), |_, _| Value::Null)
                .await
            {
                Ok(result) => return result,
                Err(error) if self.not_here_yet(account, &error) => {
                    self.pump_for(Duration::from_millis(100)).await;
                }
                Err(error) => panic!("{} failed: {error}", C::NAME),
            }
        }
    }

    /// Whether this says that the account has no such room, of one it made
    /// here less than [`PATIENCE`] ago. The homeserver answers the creation
    /// before the account's sync brings the room, and nothing can be done in
    /// it until then. Of any other room the answer is a failure.
    fn not_here_yet(&self, account: Option<&str>, error: &BackendError) -> bool {
        error.code == ErrorCode::NotFound
            && self.made.iter().any(|(by, room_id, when)| {
                account == Some(by)
                    && error.message == format!("no room {room_id}")
                    && when.elapsed() < PATIENCE
            })
    }

    /// Looks a homeserver up for a pending account, asking again while the
    /// homeserver limits it, as someone pressing Try Again would. Every test
    /// asks from one address: Continuwuity lets that ask how to log in 30
    /// times at once and then once every two seconds, and says no time.
    pub async fn discover(
        &mut self,
        account: &str,
        server: &str,
    ) -> dirac_core::protocol::auth::ServerInfo {
        let deadline = tokio::time::Instant::now() + PATIENCE;
        loop {
            let params = dirac_core::protocol::auth::DiscoverParams {
                server: server.to_owned(),
                ..Default::default()
            };
            let error = match self
                .try_request::<dirac_core::protocol::AuthDiscover>(Some(account), params)
                .await
            {
                Ok(info) => return info,
                Err(error) => error,
            };
            let Some(limit) = error
                .matrix
                .as_ref()
                .filter(|matrix| matrix.errcode == "M_LIMIT_EXCEEDED")
            else {
                panic!("auth.discover failed: {error}");
            };
            let wait = limit.retry_after_ms.map_or(Duration::from_secs(2), |ms| {
                Duration::from_millis(ms.into())
            });
            if tokio::time::Instant::now() + wait > deadline {
                panic!("auth.discover still limited: {error}");
            }
            tokio::time::sleep(wait).await;
        }
    }

    /// Opens a stream and waits for its snapshot. One of a room the account
    /// has just made is opened again until the account's sync has brought the
    /// room ([`Ui::not_here_yet`]).
    pub async fn subscribe<S: StreamDef>(
        &mut self,
        account: Option<&str>,
        params: S::Params,
    ) -> u32 {
        let params = serde_json::to_value(params).unwrap();
        loop {
            let id = self.id();
            self.subs.insert(id, (S::SHAPE, Replica::default()));
            self.backend.handle(
                &self.conn,
                Up::Sub {
                    id,
                    account: account.map(str::to_owned),
                    sign_in: None,
                    stream: S::NAME.to_owned(),
                    params: params.clone(),
                },
            );
            let ended = self
                .until(S::NAME, |ui| {
                    let replica = &ui.subs[&id].1;
                    match &replica.ended {
                        Some(error) => Some(Some(error.clone())),
                        None => (replica.snapshots > 0).then_some(None),
                    }
                })
                .await;
            match ended {
                None => return id,
                Some(error) if self.not_here_yet(account, &error) => {
                    self.subs.remove(&id);
                    self.pump_for(Duration::from_millis(100)).await;
                }
                Some(error) => panic!("{} ended: {error}", S::NAME),
            }
        }
    }

    /// Opens a stream again, as the web client does after a reconnect or a
    /// lost message: what the earlier subscription `held` stays in the
    /// replica, and the new snapshot is applied over it (a partial one
    /// adds, a complete one replaces). Waits for the first snapshot.
    pub async fn subscribe_holding<S: StreamDef>(
        &mut self,
        account: Option<&str>,
        params: S::Params,
        held: &Replica,
    ) -> u32 {
        let id = self.id();
        let replica = Replica {
            value: held.value.clone(),
            list: held.list.clone(),
            keyed: held.keyed.clone(),
            ..Replica::default()
        };
        self.subs.insert(id, (S::SHAPE, replica));
        self.backend.handle(
            &self.conn,
            Up::Sub {
                id,
                account: account.map(str::to_owned),
                sign_in: None,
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

    /// A window that shows the account with the user at it, as the UI
    /// opens one in front of the user: the account's own presence stream,
    /// and `presence.inUse`.
    pub async fn window_in_use(&mut self, account: &str) -> u32 {
        let id = self
            .subscribe::<dirac_core::protocol::OwnPresenceStream>(
                Some(account),
                dirac_core::protocol::Empty {},
            )
            .await;
        self.request::<dirac_core::protocol::PresenceInUse>(
            Some(account),
            dirac_core::protocol::Empty {},
        )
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

    pub fn replica_mut(&mut self, id: u32) -> &mut Replica {
        &mut self.subs.get_mut(&id).unwrap().1
    }

    /// Waits until the stream's replica satisfies `check`.
    pub async fn wait<T>(
        &mut self,
        id: u32,
        what: &str,
        check: impl Fn(&Replica) -> Option<T>,
    ) -> T {
        let done = self
            .done_within(PATIENCE, what, |ui| {
                let replica = &ui.subs[&id].1;
                if let Some(error) = &replica.ended {
                    panic!("the stream ended while waiting for {what}: {error}");
                }
                check(replica)
            })
            .await;
        match done {
            Some(value) => value,
            None => {
                let replica = self.replica(id);
                panic!(
                    "timed out waiting for: {what}; the stream's value is {}, its list {}, \
                     its entries {}",
                    replica.value,
                    serde_json::json!(replica.list),
                    serde_json::json!(replica.keyed),
                )
            }
        }
    }
}

/// What a [`Proxy`] does with one request.
pub enum Verdict {
    /// Passes it on to the homeserver, and the answer back.
    Forward,
    /// Passes it on with this JSON body in place of the client's, and the
    /// answer back: a request as an earlier build of the app sent it.
    Send(Value),
    /// As `Send`, and changes the homeserver's JSON answer as `Edit` does.
    SendEdit(Value, Box<dyn FnOnce(u16, Value) -> (u16, Value) + Send>),
    /// Answers it itself, with a status and a JSON body.
    Answer(u16, Value),
    /// Answers it itself, with a status, headers and a JSON body.
    AnswerWith(u16, Vec<(&'static str, String)>, Value),
    /// Answers it itself, with a status, headers and a web page, as the
    /// network of a plane or a hotel does until its user signed in there.
    Page(u16, Vec<(&'static str, String)>, &'static str),
    /// Passes it on after holding it this long, as a slow link would.
    Hold(std::time::Duration),
    /// Passes it on, and changes the homeserver's JSON answer: the function
    /// gets the status and the body and returns them as the client sees
    /// them.
    Edit(Box<dyn FnOnce(u16, Value) -> (u16, Value) + Send>),
    /// Never answers, as a homeserver that hangs.
    Hang,
    /// Closes the connection once the request is read, without an answer,
    /// as a link that drops would.
    Drop,
    /// Passes it on, and answers with this status itself when the
    /// homeserver has not answered within this time, as a proxy with a read
    /// timeout does.
    Within(std::time::Duration, u16),
    /// As `Edit`, with a function that may take its time: a test holds the
    /// homeserver's answer there until it lets it go.
    Later(LaterAnswer),
    /// Waits before deciding: a test holds the request there, before the
    /// homeserver has seen it.
    Wait(BoxFuture<Verdict>),
}

pub type BoxFuture<T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send>>;

/// The function of [`Verdict::Later`].
pub type LaterAnswer = Box<dyn FnOnce(u16, Value) -> BoxFuture<(u16, Value)> + Send>;

/// One request or answer a [`Proxy`] rule holds back until the test lets it
/// go. It holds the first one it is given after `arm`, and lets everything
/// else pass.
///
/// A client may give up on a request whose answer is held and send it again
/// (the SDK's sliding sync does when the rooms it follows change): the
/// answer held then goes to the request sent again, as a slow homeserver's
/// would, through `resent`, and only to a request the rule names the same
/// way as the one whose answer is held.
#[derive(Default)]
pub struct Hold {
    armed: std::sync::atomic::AtomicBool,
    caught: tokio::sync::watch::Sender<Option<Value>>,
    released: tokio::sync::watch::Sender<bool>,
    /// The answer held, until a request takes it.
    answer: std::sync::Mutex<Option<(u16, Value)>>,
    /// The request whose answer is held, as the rule names it.
    request: std::sync::Mutex<Option<String>>,
    /// Whether a request sent again waits for the answer held.
    resent: std::sync::atomic::AtomicBool,
    /// What the hold is for, named when it holds nothing in time.
    name: &'static str,
}

impl Hold {
    pub fn new(name: &'static str) -> Arc<Self> {
        Arc::new(Self {
            name,
            ..Self::default()
        })
    }

    /// Holds the next request or answer the rule offers.
    pub fn arm(&self) {
        use std::sync::atomic::Ordering::SeqCst;
        self.caught.send_replace(None);
        self.released.send_replace(false);
        *self.answer.lock().unwrap() = None;
        *self.request.lock().unwrap() = None;
        self.resent.store(false, SeqCst);
        self.armed.store(true, SeqCst);
    }

    /// Whether the hold is armed; disarms it.
    pub fn take(&self) -> bool {
        self.armed.swap(false, std::sync::atomic::Ordering::SeqCst)
    }

    /// Reports `what` as held, and waits until the test releases it.
    pub async fn held(&self, what: Value) {
        self.caught.send_replace(Some(what));
        let mut released = self.released.subscribe();
        let _ = released.wait_for(|released| *released).await;
    }

    /// Holds the answer to `request` until the test releases it, and gives
    /// it back to go to the client, unless the same request sent again in
    /// the meantime takes it.
    pub async fn hold_answer(
        &self,
        request: Option<String>,
        status: u16,
        body: Value,
    ) -> (u16, Value) {
        *self.request.lock().unwrap() = request;
        *self.answer.lock().unwrap() = Some((status, body.clone()));
        self.held(body.clone()).await;
        if self.resent.load(std::sync::atomic::Ordering::SeqCst) {
            // The client gave this request up; this goes nowhere.
            return (status, body);
        }
        self.answer.lock().unwrap().take().unwrap_or((status, body))
    }

    /// For a request that may be one sent again while an answer is held:
    /// the same `request` waits for the release and takes the answer held.
    pub fn resent(self: &Arc<Self>, request: &str) -> Option<Verdict> {
        if self.answer.lock().unwrap().is_none()
            || *self.released.borrow()
            || self.request.lock().unwrap().as_deref() != Some(request)
        {
            return None;
        }
        self.resent.store(true, std::sync::atomic::Ordering::SeqCst);
        let hold = self.clone();
        Some(Verdict::Wait(Box::pin(async move {
            let mut released = hold.released.subscribe();
            let _ = released.wait_for(|released| *released).await;
            match hold.answer.lock().unwrap().take() {
                Some((status, body)) => Verdict::Answer(status, body),
                None => Verdict::Forward,
            }
        })))
    }

    /// Whether a request sent again took, or waits for, the answer held.
    pub fn was_resent(&self) -> bool {
        self.resent.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Holds the homeserver's answer if it is wanted and the hold is armed;
    /// the answer goes on unchanged once released.
    pub fn answer(
        self: &Arc<Self>,
        wanted: impl FnOnce(&Value) -> bool + Send + 'static,
    ) -> Verdict {
        let hold = self.clone();
        Verdict::Later(Box::new(move |status, body| {
            Box::pin(async move {
                if wanted(&body) && hold.take() {
                    return hold.hold_answer(None, status, body).await;
                }
                (status, body)
            })
        }))
    }

    /// Holds the request before the homeserver sees it, if the hold is
    /// armed.
    pub fn request(self: &Arc<Self>) -> Verdict {
        if !self.take() {
            return Verdict::Forward;
        }
        let hold = self.clone();
        Verdict::Wait(Box::pin(async move {
            hold.held(Value::Null).await;
            Verdict::Forward
        }))
    }

    /// Waits until something is held, and gives the answer held (`null` for
    /// a request).
    pub async fn caught(&self) -> Value {
        let mut caught = self.caught.subscribe();
        let held = tokio::time::timeout(PATIENCE, caught.wait_for(Option::is_some))
            .await
            .unwrap_or_else(|_| panic!("the proxy held nothing for {} in time", self.name))
            .expect("the hold is there");
        held.clone().unwrap()
    }

    /// Lets what is held go on.
    pub fn release(&self) {
        self.released.send_replace(true);
    }
}

/// A request as a [`Proxy`]'s rule sees it.
pub struct Seen<'a> {
    pub method: &'a str,
    /// Without the query.
    pub path: &'a str,
    /// The query, without the `?`.
    pub query: &'a str,
    pub body: Value,
    /// The body as it was sent, for one that is not JSON.
    pub raw: &'a [u8],
    /// The access token the request carries, if any.
    pub token: Option<&'a str>,
}

type Rule = dyn Fn(&Seen<'_>) -> Verdict + Send + Sync;

/// A reverse proxy in front of the homeserver whose rule decides, request by
/// request, whether the homeserver answers, the proxy answers instead, or
/// the homeserver's answer is changed on the way. It records the request
/// line of everything that passes. It has no well-known file, so that a
/// client that looks for one stays with the proxy.
pub struct Proxy {
    pub url: String,
    seen: Arc<std::sync::Mutex<Vec<(std::time::Instant, String)>>>,
    plugged: tokio::sync::watch::Sender<bool>,
}

impl Proxy {
    pub async fn start(
        homeserver: &str,
        rule: impl Fn(&Seen<'_>) -> Verdict + Send + Sync + 'static,
    ) -> Self {
        let upstream = url::Url::parse(homeserver).expect("the homeserver's URL");
        let upstream = format!(
            "{}:{}",
            upstream.host_str().expect("the homeserver's host"),
            upstream
                .port_or_known_default()
                .expect("the homeserver's port")
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("a port for the proxy");
        let address = listener.local_addr().expect("the proxy's port");
        let proxy = Self {
            url: format!("http://{address}"),
            seen: Default::default(),
            plugged: tokio::sync::watch::Sender::new(true),
        };
        let rule: Arc<Rule> = Arc::new(rule);
        let seen = proxy.seen.clone();
        let mut plugged = proxy.plugged.subscribe();
        tokio::spawn(async move {
            let mut listener = Some(listener);
            loop {
                let accepted = async {
                    match &listener {
                        Some(listener) => listener.accept().await,
                        None => std::future::pending().await,
                    }
                };
                tokio::select! {
                    accepted = accepted => {
                        let Ok((client, _)) = accepted else { return };
                        let (upstream, rule, seen) = (upstream.clone(), rule.clone(), seen.clone());
                        let mut plugged = plugged.clone();
                        tokio::spawn(async move {
                            tokio::select! {
                                _ = relay(client, &upstream, &*rule, &seen) => {}
                                Ok(_) = plugged.wait_for(|plugged| !plugged) => {}
                            }
                        });
                    }
                    Ok(()) = plugged.changed() => {
                        listener = None;
                        if *plugged.borrow_and_update() {
                            let again = tokio::net::TcpListener::bind(address).await;
                            listener = Some(again.expect("the proxy's port again"));
                        }
                    }
                }
            }
        });
        proxy
    }

    /// Takes the device off the network, or puts it back: without one, every
    /// connection there is ends and no new one is taken.
    pub fn plug(&self, plugged: bool) {
        self.plugged.send_replace(plugged);
    }

    /// How many requests passed whose request line (`POST /path?query`)
    /// contains `part`.
    pub fn count(&self, part: &str) -> usize {
        self.times(part).len()
    }

    /// When the requests whose request line contains `part` passed.
    pub fn times(&self, part: &str) -> Vec<std::time::Instant> {
        self.lines(part).into_iter().map(|(at, _)| at).collect()
    }

    /// The request lines that contain `part`, with when they passed.
    pub fn lines(&self, part: &str) -> Vec<(std::time::Instant, String)> {
        self.seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, line)| line.contains(part))
            .cloned()
            .collect()
    }

    /// How many requests passed whose request line contains every one of
    /// `parts`.
    pub fn count_all(&self, parts: &[&str]) -> usize {
        self.seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, line)| parts.iter().all(|part| line.contains(part)))
            .count()
    }
}

fn response(status: u16, body: &Value) -> Vec<u8> {
    response_with(status, &[], body)
}

fn response_with(status: u16, headers: &[(&str, String)], body: &Value) -> Vec<u8> {
    let body = body.to_string();
    let headers: String = headers
        .iter()
        .map(|(name, value)| format!("{name}: {value}\r\n"))
        .collect();
    format!(
        "HTTP/1.1 {status} Proxy\r\nContent-Type: application/json\r\n{headers}\
         Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

async fn relay(
    mut client: tokio::net::TcpStream,
    upstream: &str,
    rule: &Rule,
    seen: &std::sync::Mutex<Vec<(std::time::Instant, String)>>,
) -> std::io::Result<()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    // The whole request: its head, then as much body as it says it has.
    let mut request = Vec::new();
    let mut buffer = [0; 8192];
    let head_end = loop {
        if let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") {
            break end + 4;
        }
        let read = client.read(&mut buffer).await?;
        if read == 0 {
            return Ok(());
        }
        request.extend_from_slice(&buffer[..read]);
    };
    let mut head = String::from_utf8_lossy(&request[..head_end]).into_owned();
    let length = head
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse::<usize>().ok())?
        })
        .unwrap_or(0);
    while request.len() < head_end + length {
        let read = client.read(&mut buffer).await?;
        if read == 0 {
            break;
        }
        request.extend_from_slice(&buffer[..read]);
    }
    let line = head.lines().next().unwrap_or_default().to_owned();
    let mut parts = line.split(' ');
    let method = parts.next().unwrap_or_default();
    let target = parts.next().unwrap_or_default();
    seen.lock()
        .unwrap()
        .push((std::time::Instant::now(), format!("{method} {target}")));
    if method == "GET" && target.starts_with("/.well-known/") {
        let refusal = serde_json::json!({ "errcode": "M_NOT_FOUND" });
        return client.write_all(&response(404, &refusal)).await;
    }
    let body = serde_json::from_slice(&request[head_end..]).unwrap_or(Value::Null);
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let token = head.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("authorization")
            .then(|| value.trim().strip_prefix("Bearer "))?
    });
    let mut verdict = rule(&Seen {
        method,
        path,
        query,
        body,
        raw: &request[head_end..],
        token,
    });
    while let Verdict::Wait(later) = verdict {
        verdict = later.await;
    }
    let mut within = None;
    let edit = match verdict {
        Verdict::Within(time, status) => {
            within = Some((time, status));
            None
        }
        Verdict::Answer(status, body) => return client.write_all(&response(status, &body)).await,
        Verdict::AnswerWith(status, headers, body) => {
            return client
                .write_all(&response_with(status, &headers, &body))
                .await;
        }
        Verdict::Page(status, headers, page) => {
            let headers: String = headers
                .iter()
                .map(|(name, value)| format!("{name}: {value}\r\n"))
                .collect();
            let answer = format!(
                "HTTP/1.1 {status} Portal\r\nContent-Type: text/html; charset=utf-8\r\n\
                 {headers}Content-Length: {}\r\nConnection: close\r\n\r\n{page}",
                page.len()
            );
            return client.write_all(answer.as_bytes()).await;
        }
        Verdict::Forward => None,
        Verdict::Send(body) => {
            replace_body(&mut head, &mut request, head_end, &body);
            None
        }
        Verdict::SendEdit(body, edit) => {
            replace_body(&mut head, &mut request, head_end, &body);
            Some(Box::new(move |status, body| {
                Box::pin(std::future::ready(edit(status, body))) as BoxFuture<_>
            }) as LaterAnswer)
        }
        Verdict::Hold(time) => {
            tokio::time::sleep(time).await;
            None
        }
        Verdict::Edit(edit) => Some(Box::new(move |status, body| {
            Box::pin(std::future::ready(edit(status, body))) as BoxFuture<_>
        }) as LaterAnswer),
        Verdict::Later(edit) => Some(edit),
        Verdict::Hang => return std::future::pending().await,
        Verdict::Drop => return Ok(()),
        Verdict::Wait(_) => unreachable!(),
    };
    // An answer to change is asked for uncompressed.
    let head = if edit.is_some() {
        head.split_inclusive("\r\n")
            .filter(|line| {
                !line
                    .split(':')
                    .next()
                    .is_some_and(|name| name.eq_ignore_ascii_case("accept-encoding"))
            })
            .collect::<String>()
    } else {
        head
    };
    let request = [head.as_bytes(), &request[head_end..]].concat();

    // The homeserver closes the connection after its answer, so that every
    // request comes through here with its own head.
    let mut server = tokio::net::TcpStream::connect(upstream).await?;
    let first_end = head.find("\r\n").unwrap_or(head.len());
    let mut forwarded = head.as_bytes()[..first_end].to_vec();
    forwarded.extend_from_slice(b"\r\nConnection: close");
    forwarded.extend_from_slice(&request[first_end..]);
    server.write_all(&forwarded).await?;
    if let Some((time, status)) = within {
        let mut first = [0; 8192];
        let read = match tokio::time::timeout(time, server.read(&mut first)).await {
            Ok(read) => read?,
            Err(_) => {
                let refusal = serde_json::json!({ "errcode": "M_UNKNOWN", "error": "timeout" });
                return client.write_all(&response(status, &refusal)).await;
            }
        };
        client.write_all(&first[..read]).await?;
    }
    let Some(edit) = edit else {
        tokio::io::copy_bidirectional(&mut client, &mut server).await?;
        return Ok(());
    };
    let mut answer = Vec::new();
    server.read_to_end(&mut answer).await?;
    let split = answer
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map_or(answer.len(), |end| end + 4);
    let status = String::from_utf8_lossy(&answer[..split])
        .split(' ')
        .nth(1)
        .and_then(|status| status.parse().ok())
        .unwrap_or(500);
    let head = String::from_utf8_lossy(&answer[..split]).to_ascii_lowercase();
    let raw = if head.contains("transfer-encoding: chunked") {
        dechunked(&answer[split..])
    } else {
        answer[split..].to_vec()
    };
    // What is not JSON goes to the client as the homeserver sent it.
    let Ok(body) = serde_json::from_slice::<Value>(&raw) else {
        return client.write_all(&answer).await;
    };
    let (status, body) = edit(status, body).await;
    // The other headers are the homeserver's: some say what the body is.
    let answer = String::from_utf8_lossy(&answer[..split]);
    let headers: Vec<_> = answer
        .lines()
        .skip(1)
        .filter_map(|line| line.split_once(':'))
        .filter(|(name, _)| {
            ![
                "connection",
                "content-encoding",
                "content-length",
                "content-type",
                "transfer-encoding",
            ]
            .iter()
            .any(|ours| name.eq_ignore_ascii_case(ours))
        })
        .map(|(name, value)| (name, value.trim().to_owned()))
        .collect();
    client
        .write_all(&response_with(status, &headers, &body))
        .await
}

/// Puts `body` in place of the request's body, whose head is `head` and
/// ends at `head_end`.
fn replace_body(head: &mut String, request: &mut Vec<u8>, head_end: usize, body: &Value) {
    let body = body.to_string();
    *head = head
        .split_inclusive("\r\n")
        .map(|line| {
            let named = line
                .split(':')
                .next()
                .is_some_and(|name| name.eq_ignore_ascii_case("content-length"));
            if named {
                format!("Content-Length: {}\r\n", body.len())
            } else {
                line.to_owned()
            }
        })
        .collect();
    request.truncate(head_end);
    request.extend_from_slice(body.as_bytes());
}

/// The body of an answer sent in chunks, put back together.
fn dechunked(mut rest: &[u8]) -> Vec<u8> {
    let mut body = Vec::new();
    loop {
        let Some(line_end) = rest.windows(2).position(|w| w == b"\r\n") else {
            return body;
        };
        let size = String::from_utf8_lossy(&rest[..line_end]);
        let size = size.split(';').next().unwrap_or_default().trim();
        let Ok(size) = usize::from_str_radix(size, 16) else {
            return body;
        };
        if size == 0 {
            return body;
        }
        let start = line_end + 2;
        let Some(chunk) = rest.get(start..start + size) else {
            return body;
        };
        body.extend_from_slice(chunk);
        rest = rest.get(start + size + 2..).unwrap_or_default();
    }
}
