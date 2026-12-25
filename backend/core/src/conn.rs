//! Connections and subscriptions. A connection is one UI: a browser tab, a
//! window of the desktop app, a socket of the bouncer. Each has its own
//! request IDs and its own open streams over the shared backend.

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    task::{Context, Poll, Waker},
    time::Duration,
};

use dirac_protocol::{BackendError, Down, ErrorCode, ask::AskDef};
use futures_util::task::{ArcWake, AtomicWaker};
use matrix_sdk::executor::JoinHandle;
// The clock `matrix_sdk::sleep` keeps: Tokio's natively, which tests can
// pause.
#[cfg(target_family = "wasm")]
use matrix_sdk::ruma::time::Instant;
use serde::Serialize;
use serde_json::Value;
use tokio::sync::{Notify, oneshot};
#[cfg(not(target_family = "wasm"))]
use tokio::time::Instant;

/// Delivers a message to the UI. Must not block.
#[cfg(not(target_family = "wasm"))]
pub type Sink = Arc<dyn Fn(Down) + Send + Sync>;
#[cfg(target_family = "wasm")]
pub type Sink = Arc<dyn Fn(Down)>;

/// The tasks that feed this connection's subscriptions.
#[derive(Default)]
struct Subs {
    closed: bool,
    open: HashMap<u32, JoinHandle<()>>,
    /// Subscriptions whose task was over before it was registered.
    finished_early: HashSet<u32>,
    /// Subscriptions that were closed and whose task has yet to let go of
    /// what it holds.
    ending: HashSet<u32>,
}

impl Subs {
    fn abort(&mut self, id: u32, task: JoinHandle<()>) {
        self.ending.insert(id);
        task.abort();
    }
}

pub struct Connection {
    sink: Sink,
    subs: Mutex<Subs>,
    /// Woken when a closed subscription has let go of everything.
    ended: Notify,
    /// The questions put to this UI that wait for an answer, by ID. None
    /// once the connection is closed: nobody can answer any more, and a
    /// question asked then fails at once.
    asks: Mutex<Option<HashMap<u32, oneshot::Sender<Value>>>>,
    next_ask: AtomicU32,
    /// Set first thing as the connection closes, before any stream stops.
    closing: AtomicBool,
}

impl Connection {
    pub fn new(sink: Sink) -> Arc<Self> {
        Arc::new(Self {
            sink,
            subs: Mutex::new(Subs::default()),
            ended: Notify::new(),
            asks: Mutex::new(Some(HashMap::new())),
            next_ask: AtomicU32::new(1),
            closing: AtomicBool::new(false),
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
        let mut subs = self.subs.lock().unwrap();
        // An accepted send can finish registering after close drained the tasks.
        if subs.closed {
            task.abort();
            return;
        }
        // Already over (`sub_finished`): nothing to keep.
        if subs.finished_early.remove(&id) {
            return;
        }
        if let Some(old) = subs.open.insert(id, task) {
            old.abort();
        }
    }

    pub fn remove_sub(&self, id: u32) {
        let mut subs = self.subs.lock().unwrap();
        if let Some(task) = subs.open.remove(&id) {
            subs.abort(id, task);
        }
    }

    /// The task of a subscription let go of its stream.
    fn sub_let_go(&self, id: u32) {
        if self.subs.lock().unwrap().ending.remove(&id) {
            self.ended.notify_waiters();
        }
    }

    /// Waits for a subscription that was closed to let go of what its stream
    /// holds: its task ends a moment after it was closed. Does not wait for
    /// one that is open.
    pub async fn closed_sub_ended(&self, id: u32) {
        loop {
            let ended = self.ended.notified();
            let mut ended = std::pin::pin!(ended);
            ended.as_mut().enable();
            if !self.subs.lock().unwrap().ending.contains(&id) {
                return;
            }
            ended.await;
        }
    }

    /// The task of a subscription is over, after it ended the stream or
    /// when it had nothing more to send: the connection lets go of it. Each
    /// task registered with [`Self::add_sub`] says so as it returns, which
    /// may be before it is registered.
    pub fn sub_finished(&self, id: u32) {
        let mut subs = self.subs.lock().unwrap();
        if !subs.closed && subs.open.remove(&id).is_none() {
            subs.finished_early.insert(id);
        }
    }

    /// How many subscriptions have a task the connection holds.
    #[cfg(test)]
    fn subs_held(&self) -> usize {
        self.subs.lock().unwrap().open.len()
    }

    /// Closes every stream, when the UI went away. Questions still open are
    /// given up, and so is any a command asks from now on: the commands
    /// waiting on them fail `cancelled` and let go of what they hold.
    pub fn close(&self) {
        self.closing.store(true, Ordering::SeqCst);
        let mut subs = self.subs.lock().unwrap();
        subs.closed = true;
        for (id, task) in std::mem::take(&mut subs.open) {
            subs.abort(id, task);
        }
        subs.finished_early.clear();
        drop(subs);
        // Dropping the senders wakes every command waiting for an answer.
        self.asks.lock().unwrap().take();
    }

    /// Whether the connection closes or closed: true for a stream that
    /// stops because of that, rather than because the UI closed it.
    pub fn is_closing(&self) -> bool {
        self.closing.load(Ordering::SeqCst)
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

    /// The ID of the subscription.
    pub fn subscription(&self) -> u32 {
        self.sub
    }

    /// The connection the stream goes to.
    pub fn connection(&self) -> Arc<Connection> {
        self.conn.clone()
    }

    fn next_seq(&self) -> u32 {
        self.seq.fetch_add(1, Ordering::Relaxed)
    }

    /// The complete state of the stream: the UI replaces what it holds.
    pub fn snap<T: Serialize>(&self, data: &T) {
        self.send_snap(data, false);
    }

    /// What the backend knows of the stream's state while it does not know
    /// all of it: the UI adds and updates, and removes nothing (see
    /// `Down::Snap`). Only for keyed and value streams; a complete
    /// snapshot ([`Self::snap`]) has to follow once the rest is known, or
    /// what the UI held from before stays.
    pub fn snap_partial<T: Serialize>(&self, data: &T) {
        self.send_snap(data, true);
    }

    fn send_snap<T: Serialize>(&self, data: &T, partial: bool) {
        match to_json(data) {
            Ok(data) => self.conn.send(Down::Snap {
                sub: self.sub,
                seq: self.next_seq(),
                data,
                partial,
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

impl Drop for Emitter {
    /// The stream it served is gone: it borrows this. One that broke says
    /// so, or whoever opened it would wait for it for good. (In a browser
    /// the whole worker ends then, `worker.ts`.)
    fn drop(&mut self) {
        if std::thread::panicking() {
            self.end(BackendError::internal("the stream broke"));
            self.conn.sub_finished(self.sub);
        }
        self.conn.sub_let_go(self.sub);
    }
}

/// How often a command that gets on says so, at most (`Down::Working`).
/// The UI's shortest bound on silence is many times this.
pub const WORKING_EVERY: Duration = Duration::from_secs(5);

/// Tells the UI that one command is still at work (`Down::Working`): each
/// time it got on, if the last word about it is [`WORKING_EVERY`] old.
pub struct Beat {
    conn: Arc<Connection>,
    id: u32,
    /// When the command last got on, and when the UI last heard of it.
    times: Mutex<(Instant, Instant)>,
}

impl Beat {
    pub fn new(conn: Arc<Connection>, id: u32) -> Arc<Self> {
        let now = Instant::now();
        Arc::new(Self {
            conn,
            id,
            times: Mutex::new((now, now)),
        })
    }

    /// The command got on: woken by what it waited for, or by progress it
    /// reports itself (an upload's).
    pub fn got_on(&self) {
        let now = Instant::now();
        let tell = {
            let mut times = self.times.lock().unwrap();
            times.0 = now;
            let tell = now.duration_since(times.1) >= WORKING_EVERY;
            if tell {
                times.1 = now;
            }
            tell
        };
        if tell {
            self.conn.send(Down::Working { id: self.id });
        }
    }

    /// How long ago the command last got on.
    fn idle_for(&self) -> Duration {
        Instant::now().duration_since(self.times.lock().unwrap().0)
    }
}

/// Wakes a watched command, noting that what it waited for moved.
struct Woken {
    woken: AtomicBool,
    outer: AtomicWaker,
}

impl ArcWake for Woken {
    fn wake_by_ref(woken: &Arc<Self>) {
        woken.woken.store(true, Ordering::Release);
        woken.outer.wake();
    }
}

#[cfg(not(target_family = "wasm"))]
type Timer = Pin<Box<dyn Future<Output = ()> + Send>>;
#[cfg(target_family = "wasm")]
type Timer = Pin<Box<dyn Future<Output = ()>>>;

/// A command's future, watched ([`watched`]).
pub struct Watched<F: Future> {
    future: Pin<Box<F>>,
    beat: Arc<Beat>,
    woken: Arc<Woken>,
    waker: Waker,
    idle: Option<Duration>,
    timer: Option<Timer>,
}

/// Runs a command's future, telling the UI it is still at work each time
/// the future got on ([`Beat`]): only a future that was woken counts, not
/// one that waits on something that never moves. With `idle`, a command
/// that got nowhere for that long is given up: its future is dropped, with
/// whatever it holds, and `None` is the outcome.
pub fn watched<F: Future>(beat: Arc<Beat>, idle: Option<Duration>, future: F) -> Watched<F> {
    let woken = Arc::new(Woken {
        // Polled first, as a start.
        woken: AtomicBool::new(true),
        outer: AtomicWaker::new(),
    });
    Watched {
        future: Box::pin(future),
        beat,
        waker: futures_util::task::waker(woken.clone()),
        woken,
        idle,
        timer: None,
    }
}

impl<F: Future> Future for Watched<F> {
    type Output = Option<F::Output>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let this = self.get_mut();
        this.woken.outer.register(cx.waker());
        if this.woken.woken.swap(false, Ordering::AcqRel) {
            let mut inner = Context::from_waker(&this.waker);
            if let Poll::Ready(output) = this.future.as_mut().poll(&mut inner) {
                return Poll::Ready(Some(output));
            }
            this.beat.got_on();
        }
        let Some(idle) = this.idle else {
            return Poll::Pending;
        };
        loop {
            let idle_for = this.beat.idle_for();
            if idle_for >= idle {
                return Poll::Ready(None);
            }
            let timer = this
                .timer
                .get_or_insert_with(|| Box::pin(matrix_sdk::sleep::sleep(idle - idle_for)));
            match timer.as_mut().poll(cx) {
                Poll::Pending => return Poll::Pending,
                // Looked at again: the command may have got on meanwhile.
                Poll::Ready(()) => this.timer = None,
            }
        }
    }
}

/// Runs what may wait for the homeserver longer than the UI bears silence,
/// by design (a rate limit it asked to wait out): wakes the command now and
/// then, which tells the UI it is still at work. Only for what ends by
/// itself: every request in it has a time limit of its own.
pub async fn awake<F: Future>(future: F) -> F::Output {
    let mut future = Box::pin(future);
    loop {
        tokio::select! {
            output = &mut future => return output,
            () = matrix_sdk::sleep::sleep(AWAKE_EVERY) => {}
        }
    }
}

/// Well within the UI's shortest bound on silence.
const AWAKE_EVERY: Duration = Duration::from_secs(20);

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
    async fn a_subscription_registered_after_close_is_aborted() {
        let (conn, _received) = connection();
        let task = tokio::spawn(std::future::pending());
        let abort = task.abort_handle();
        conn.close();
        conn.add_sub(1, task);
        assert_eq!(conn.subs_held(), 0);
        tokio::task::yield_now().await;
        assert!(abort.is_finished());
        conn.sub_finished(1);
        assert!(conn.subs.lock().unwrap().finished_early.is_empty());
    }

    #[tokio::test]
    async fn a_closed_subscription_ends_once_its_stream_is_gone() {
        let (conn, _received) = connection();
        for id in [1, 2] {
            let emitter = Emitter::new(conn.clone(), id);
            let task = tokio::spawn(async move {
                std::future::pending::<()>().await;
                drop(emitter);
            });
            conn.add_sub(id, task);
        }
        // One that is open, or that there never was, is not waited for.
        conn.closed_sub_ended(1).await;
        conn.closed_sub_ended(3).await;
        conn.remove_sub(1);
        assert!(conn.subs.lock().unwrap().ending.contains(&1));
        let ended = tokio::time::timeout(Duration::from_secs(5), conn.closed_sub_ended(1));
        ended.await.expect("it lets go");
        conn.close();
        let ended = tokio::time::timeout(Duration::from_secs(5), conn.closed_sub_ended(2));
        ended.await.expect("it lets go");
        assert!(conn.subs.lock().unwrap().ending.is_empty());
    }

    #[tokio::test]
    async fn a_stream_that_breaks_ends() {
        let (conn, mut received) = connection();
        let emitter = Emitter::new(conn.clone(), 1);
        let task = tokio::spawn(async move {
            emitter.snap(&1);
            tokio::task::yield_now().await;
            panic!("broken on purpose by a test");
        });
        conn.add_sub(1, task);
        assert!(matches!(
            received.recv().await,
            Some(Down::Snap { sub: 1, .. })
        ));
        assert!(matches!(
            received.recv().await,
            Some(Down::End { sub: 1, .. })
        ));
        while conn.subs_held() > 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    #[tokio::test]
    async fn a_subscription_whose_task_is_over_is_let_go_of() {
        let (conn, _received) = connection();
        // Registered, then over.
        let (go, wait) = oneshot::channel::<()>();
        let task = {
            let conn = conn.clone();
            tokio::spawn(async move {
                let _ = wait.await;
                conn.sub_finished(1);
            })
        };
        conn.add_sub(1, task);
        assert_eq!(conn.subs_held(), 1);
        go.send(()).unwrap();
        while conn.subs_held() != 0 {
            tokio::task::yield_now().await;
        }
        // Over before it was registered.
        let task = {
            let conn = conn.clone();
            tokio::spawn(async move { conn.sub_finished(2) })
        };
        while !task.is_finished() {
            tokio::task::yield_now().await;
        }
        conn.add_sub(2, task);
        assert_eq!(conn.subs_held(), 0);
        // One still running stays until it is closed.
        conn.add_sub(3, tokio::spawn(std::future::pending()));
        assert_eq!(conn.subs_held(), 1);
        conn.remove_sub(3);
        assert_eq!(conn.subs_held(), 0);
        assert!(conn.subs.lock().unwrap().finished_early.is_empty());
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

    /// Drops itself into a flag, to tell that a future was let go of.
    struct Dropped(Arc<AtomicBool>);

    impl Drop for Dropped {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Release);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_command_that_gets_on_says_so_every_few_seconds() {
        let (conn, mut received) = connection();
        let beat = Beat::new(conn.clone(), 9);
        // Woken every second for twelve seconds.
        let work = async {
            for _ in 0..12 {
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            "done"
        };
        let outcome = watched(beat, Some(Duration::from_secs(3)), work).await;
        assert_eq!(outcome, Some("done"));
        let mut working = 0;
        while let Ok(down) = received.try_recv() {
            assert!(matches!(down, Down::Working { id: 9 }));
            working += 1;
        }
        // At 5 s and at 10 s, and the idle bound never ran out.
        assert_eq!(working, 2);
    }

    /// What waits out a long rate limit is heard of within the page's bound
    /// on silence (60 seconds) all the while.
    #[tokio::test(start_paused = true)]
    async fn a_long_wait_by_design_says_it_is_at_work() {
        let (conn, mut received) = connection();
        let wait = awake(tokio::time::sleep(Duration::from_secs(290)));
        let command = tokio::spawn(watched(Beat::new(conn, 4), None, wait));
        for _ in 0..5 {
            let heard = tokio::time::timeout(Duration::from_secs(55), received.recv()).await;
            assert!(matches!(heard, Ok(Some(Down::Working { id: 4 }))));
        }
        assert_eq!(command.await.unwrap(), Some(()));
    }

    #[tokio::test(start_paused = true)]
    async fn a_command_that_gets_nowhere_is_given_up_and_let_go_of() {
        let (conn, mut received) = connection();
        let beat = Beat::new(conn.clone(), 4);
        let dropped = Arc::new(AtomicBool::new(false));
        let holds = Dropped(dropped.clone());
        let stuck = async move {
            let _holds = holds;
            std::future::pending::<()>().await;
        };
        let started = tokio::time::Instant::now();
        let outcome = watched(beat, Some(Duration::from_secs(50)), stuck).await;
        assert_eq!(outcome, None);
        let waited = started.elapsed();
        assert!(waited >= Duration::from_secs(50) && waited < Duration::from_secs(51));
        assert!(dropped.load(Ordering::Acquire), "the stuck future was kept");
        // A stuck command never says it is at work.
        assert!(received.try_recv().is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn a_command_that_got_on_lately_is_not_given_up() {
        let (conn, _received) = connection();
        let beat = Beat::new(conn.clone(), 4);
        // Silent for 40 s, then for 40 s again: never 50 s in a row.
        let slow = async {
            tokio::time::sleep(Duration::from_secs(40)).await;
            tokio::time::sleep(Duration::from_secs(40)).await;
            "done"
        };
        let outcome = watched(beat, Some(Duration::from_secs(50)), slow).await;
        assert_eq!(outcome, Some("done"));
    }
}
