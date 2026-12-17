//! The way between a window's page and the backend.
//!
//! Every message the backend sends a window gets a number and is kept until
//! the page says it has it. The page takes them with requests of its own,
//! under the media scheme (`/link/take`), each naming the last number it
//! has: a request or an answer that is lost is asked again with the same
//! number, and nothing goes missing or comes twice. That way needs neither
//! Tauri's channels nor the webview's script evaluation, which delivers in
//! order and stops for good at the first message it loses (on Android, all
//! of them together, when its looper lets go of its pipe).
//!
//! What the page sends goes in numbered batches. The page sends a batch
//! again, with the same number, until it hears that it arrived; a batch
//! whose number arrived before is not handled again, so no command is
//! ever run twice.
//!
//! While the app is off screen (Android), a request for messages from a
//! page that needs none at once is held until the app is back, or for as
//! long as a request may wait: Android's webview goes on running a page in
//! the background and never says it is hidden, and every answer costs.

use std::{
    collections::VecDeque,
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use tokio::sync::Notify;

/// How long a request for messages waits for one when none is there: one
/// request every so long is all an idle page costs. On Android safely
/// within the 30 s after which its webview gives up on a custom scheme's
/// answer (`media::ANSWER_WITHIN`); elsewhere nothing limits it.
pub(crate) const WAIT: Duration = if cfg!(target_os = "android") {
    Duration::from_secs(25)
} else {
    Duration::from_secs(50)
};

/// How long a prompt request (a command waiting or a call open) waits at
/// most: safely within the page's 30 s reply deadline (`REPLY_MS`) on
/// desktop too, so a quiet long command (such as SSO) or call never falsely
/// raises a fault while a stalled request still recovers before 60 s.
pub(crate) const PROMPT_WAIT: Duration = Duration::from_secs(25);

/// How long a request for messages waits when none is there.
pub(crate) fn wait_for(prompt: bool) -> Duration {
    if prompt { WAIT.min(PROMPT_WAIT) } else { WAIT }
}

/// How many messages at most go to the page in one answer.
const BATCH: usize = 512;

/// How many bytes of messages one answer carries at most, unless a single
/// message is larger.
#[cfg(target_os = "android")]
const BATCH_BYTES: usize = 2 << 20;
#[cfg(not(target_os = "android"))]
const BATCH_BYTES: usize = 4 << 20;

/// How many bytes of messages are kept for a page that does not take them.
/// Past that, they are dropped and the page has to connect again (its
/// streams then start over); a page that takes its messages never gets
/// near it. The same on every system: it is a ceiling, not memory in use,
/// and one snapshot over it (a very large room's members) ends its stream.
const KEPT_BYTES: usize = 64 << 20;

/// What a request for messages gets.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Taken {
    /// The messages after the one the page named, in order, as JSON:
    /// `{"first": <number of the first>, "up": <the last batch from the
    /// page that arrived>, "downs": [...]}`. `downs` may be empty.
    Messages(String),
    /// Messages after the one named were dropped (`KEPT_BYTES`), or the
    /// page names one it cannot have: it has to connect again.
    Lost,
    /// The window reloaded, closed, or was replaced by a newer connection.
    Closed,
}

#[derive(Default)]
struct Down {
    /// The number the next message gets. The first is 1; the page starts by
    /// naming 0.
    next: u64,
    /// Messages not known to be at the page, oldest first, with their
    /// numbers.
    kept: VecDeque<(u64, String)>,
    kept_bytes: usize,
    /// Messages were dropped: the page has to connect again.
    lost: bool,
    /// The connection was replaced or disconnected.
    closed: bool,
}

/// Wakes the requests held while the app was off screen, once it is back.
pub(crate) struct Screen {
    back: Notify,
}

impl Screen {
    pub(crate) fn new() -> Self {
        Self {
            back: Notify::new(),
        }
    }

    /// The app is on screen again; said after whatever tells it is set.
    #[cfg(any(target_os = "android", test))]
    pub(crate) fn came_back(&self) {
        self.back.notify_waiters();
    }
}

/// The app's one [`Screen`].
pub(crate) fn screen() -> &'static Screen {
    static SCREEN: OnceLock<Screen> = OnceLock::new();
    SCREEN.get_or_init(Screen::new)
}

/// One window connection's way to its page.
pub(crate) struct Link {
    down: Mutex<Down>,
    /// Wakes the request that waits for messages.
    arrived: Notify,
    /// Wakes requests held off screen when this connection ends.
    closed: Notify,
    /// The number of the last batch from the page that was handled.
    up: Mutex<u64>,
    /// The same, for answers, which must not wait on a batch being handled.
    up_done: AtomicU64,
}

impl Link {
    pub(crate) fn new() -> Self {
        Self {
            down: Mutex::new(Down {
                next: 1,
                ..Down::default()
            }),
            arrived: Notify::new(),
            closed: Notify::new(),
            up: Mutex::new(0),
            up_done: AtomicU64::new(0),
        }
    }

    /// Ends the link when its window reloaded, closed, or was replaced:
    /// wakes any waiting request and drops kept messages at once.
    pub(crate) fn close(&self) {
        {
            let mut down = self.down.lock().unwrap();
            down.closed = true;
            down.kept.clear();
            down.kept_bytes = 0;
        }
        self.arrived.notify_waiters();
        self.closed.notify_waiters();
    }

    /// Keeps a message for the page.
    pub(crate) fn push(&self, message: String) {
        // A snapshot larger than the entire budget will never fit, even on
        // a fresh connection. Only its stream ends. Read just the envelope
        // and skip the payload without allocating another copy of it.
        let message = if message.len() > KEPT_BYTES {
            #[derive(serde::Deserialize)]
            struct Envelope {
                sub: Option<u32>,
                id: Option<u32>,
                req: Option<u32>,
            }
            let Ok(envelope) = serde_json::from_str::<Envelope>(&message) else {
                return;
            };
            let error = dirac_protocol::BackendError::bad_request(
                "This reply is too large to display in the app.",
            );
            let replacement = if let Some(sub) = envelope.sub {
                dirac_protocol::Down::End { sub, error }
            } else if let Some(id) = envelope.req.or(envelope.id) {
                dirac_protocol::Down::err(id, error)
            } else {
                tracing::warn!("one event was too large for the window");
                return;
            };
            serde_json::to_string(&replacement).expect("a fixed error is serializable")
        } else {
            message
        };
        {
            let mut down = self.down.lock().unwrap();
            if down.lost || down.closed {
                return;
            }
            let number = down.next;
            down.next += 1;
            down.kept_bytes += message.len();
            down.kept.push_back((number, message));
            if down.kept_bytes > KEPT_BYTES {
                tracing::warn!(
                    kept = down.kept.len(),
                    "the page did not take its messages; it has to connect again"
                );
                down.kept.clear();
                down.kept_bytes = 0;
                down.lost = true;
            }
        }
        self.arrived.notify_waiters();
    }

    /// The messages after number `after`, which the page has: those up to
    /// it are let go. Waits up to `wait` when there are none. While `held`
    /// says so (the app is off screen and the page needs nothing at once),
    /// waits until `screen` says the app is back, or for `wait`, and then
    /// answers with all that came meanwhile.
    pub(crate) async fn take(
        &self,
        after: u64,
        wait: Duration,
        held: impl Fn() -> bool,
        screen: &Screen,
    ) -> Taken {
        // Registered before looking, so that a message pushed, a close, or a
        // return in between still wakes the wait.
        let arrived = self.arrived.notified();
        tokio::pin!(arrived);
        arrived.as_mut().enable();
        let closed = self.closed.notified();
        tokio::pin!(closed);
        closed.as_mut().enable();
        let back = screen.back.notified();
        tokio::pin!(back);
        back.as_mut().enable();
        if self.down.lock().unwrap().closed {
            return Taken::Closed;
        }
        if held() {
            let _ = tokio::time::timeout(wait, async {
                tokio::select! {
                    () = back => {}
                    () = closed => {}
                }
            })
            .await;
            return self.ready(after, true).unwrap_or(Taken::Lost);
        }
        if let Some(taken) = self.ready(after, false) {
            return taken;
        }
        let _ = tokio::time::timeout(wait, arrived).await;
        self.ready(after, true).unwrap_or(Taken::Lost)
    }

    /// What `take` answers now, if it has something, or `always`.
    fn ready(&self, after: u64, always: bool) -> Option<Taken> {
        let mut down = self.down.lock().unwrap();
        if down.closed {
            return Some(Taken::Closed);
        }
        if down.lost || after >= down.next {
            return Some(Taken::Lost);
        }
        while down
            .kept
            .front()
            .is_some_and(|(number, _)| *number <= after)
        {
            let (_, message) = down.kept.pop_front().unwrap();
            down.kept_bytes -= message.len();
        }
        // The page names a message that was let go after an earlier
        // request named a later one: it cannot be given again.
        if after + 1 < down.next && down.kept.front().map(|(number, _)| *number) != Some(after + 1)
        {
            return Some(Taken::Lost);
        }
        if down.kept.is_empty() && !always {
            return None;
        }
        let up = self.up_done();
        let mut json = format!("{{\"first\":{},\"up\":{up},\"downs\":[", after + 1);
        let mut bytes = 0;
        for (index, (_, message)) in down.kept.iter().enumerate() {
            if index == BATCH || (index > 0 && bytes + message.len() > BATCH_BYTES) {
                break;
            }
            if index > 0 {
                json.push(',');
            }
            json.push_str(message);
            bytes += message.len();
        }
        json.push_str("]}");
        Some(Taken::Messages(json))
    }

    /// Handles batch `batch` from the page with `handle`, unless a batch of
    /// that number or a later one was handled already: one sent again
    /// because word of it did not come back. Answers whether it handled it.
    pub(crate) fn arrived_up(&self, batch: u64, handle: impl FnOnce()) -> bool {
        let mut up = self.up.lock().unwrap();
        if batch <= *up {
            return false;
        }
        handle();
        *up = batch;
        self.up_done.store(batch, Ordering::SeqCst);
        // The page hears of it from the answer to its send, or with the
        // next messages: waking the request that waits would cost an
        // answer for every batch.
        true
    }

    /// The number of the last batch from the page that was handled.
    pub(crate) fn up_done(&self) -> u64 {
        self.up_done.load(Ordering::SeqCst)
    }
}

/// Reads the `name=value` pairs of a query.
pub(crate) fn query_number(query: Option<&str>, name: &str) -> Option<u64> {
    query?
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(key, _)| *key == name)
        .and_then(|(_, value)| value.parse().ok())
}

/// Reads a text value of a query.
pub(crate) fn query_text<'a>(query: Option<&'a str>, name: &str) -> Option<&'a str> {
    query?
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(key, _)| *key == name)
        .map(|(_, value)| value)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn messages(taken: Taken) -> serde_json::Value {
        match taken {
            Taken::Messages(json) => serde_json::from_str(&json).unwrap(),
            Taken::Lost => panic!("lost"),
            Taken::Closed => panic!("closed"),
        }
    }

    #[tokio::test]
    async fn a_lost_answer_is_given_again_and_nothing_comes_twice() {
        let link = Link::new();
        link.push("\"a\"".into());
        link.push("\"b\"".into());
        let first = messages(link.take(0, WAIT, || false, &Screen::new()).await);
        assert_eq!(first["first"], 1);
        assert_eq!(first["downs"], serde_json::json!(["a", "b"]));
        // That answer never reached the page: it names 0 again.
        let again = messages(link.take(0, WAIT, || false, &Screen::new()).await);
        assert_eq!(again["downs"], serde_json::json!(["a", "b"]));
        link.push("\"c\"".into());
        let next = messages(link.take(2, WAIT, || false, &Screen::new()).await);
        assert_eq!(next["first"], 3);
        assert_eq!(next["downs"], serde_json::json!(["c"]));
    }

    #[tokio::test]
    async fn a_request_waits_for_a_message_and_answers_empty_after_a_while() {
        let link = std::sync::Arc::new(Link::new());
        let empty = messages(
            link.take(0, Duration::from_millis(10), || false, &Screen::new())
                .await,
        );
        assert_eq!(empty["downs"], serde_json::json!([]));
        let waiting = tokio::spawn({
            let link = link.clone();
            async move { link.take(0, WAIT, || false, &Screen::new()).await }
        });
        tokio::task::yield_now().await;
        link.push("\"late\"".into());
        let late = messages(waiting.await.unwrap());
        assert_eq!(late["downs"], serde_json::json!(["late"]));
    }

    #[tokio::test]
    async fn off_screen_a_request_waits_for_the_app_to_come_back() {
        let link = std::sync::Arc::new(Link::new());
        let screen = std::sync::Arc::new(Screen::new());
        let off = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let waiting = tokio::spawn({
            let (link, screen, off) = (link.clone(), screen.clone(), off.clone());
            async move {
                link.take(0, WAIT, move || off.load(Ordering::SeqCst), &screen)
                    .await
            }
        });
        tokio::task::yield_now().await;
        link.push("\"a\"".into());
        link.push("\"b\"".into());
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(!waiting.is_finished(), "answered off screen");
        off.store(false, Ordering::SeqCst);
        screen.came_back();
        let both = messages(waiting.await.unwrap());
        assert_eq!(both["downs"], serde_json::json!(["a", "b"]));
        // Off screen still, it answers after `wait` with what came.
        link.push("\"c\"".into());
        let wait = Duration::from_millis(100);
        let since = std::time::Instant::now();
        let later = messages(link.take(2, wait, || true, &screen).await);
        assert_eq!(later["downs"], serde_json::json!(["c"]));
        assert!(since.elapsed() >= wait);
    }

    #[tokio::test]
    async fn a_batch_sent_again_is_handled_once() {
        let link = Link::new();
        let mut handled = 0;
        assert!(link.arrived_up(1, || handled += 1));
        // Word of batch 1 was lost; the page sends it again.
        assert!(!link.arrived_up(1, || handled += 1));
        assert!(link.arrived_up(2, || handled += 1));
        assert_eq!(handled, 2);
        assert_eq!(link.up_done(), 2);
        let answer = messages(link.take(0, Duration::ZERO, || false, &Screen::new()).await);
        assert_eq!(answer["up"], 2);
    }

    #[tokio::test]
    async fn a_page_that_does_not_take_its_messages_has_to_connect_again() {
        let link = Link::new();
        let big = format!("\"{}\"", "x".repeat(1 << 20));
        for _ in 0..70 {
            link.push(big.clone());
        }
        assert_eq!(
            link.take(0, Duration::ZERO, || false, &Screen::new()).await,
            Taken::Lost
        );
    }

    #[tokio::test]
    async fn a_number_already_let_go_cannot_be_named_again() {
        let link = Link::new();
        link.push("\"a\"".into());
        link.push("\"b\"".into());
        messages(link.take(2, Duration::ZERO, || false, &Screen::new()).await);
        assert_eq!(
            link.take(0, Duration::ZERO, || false, &Screen::new()).await,
            Taken::Lost
        );
        assert_eq!(
            link.take(9, Duration::ZERO, || false, &Screen::new()).await,
            Taken::Lost
        );
    }

    /// A very large room's member list is one snapshot of tens of MiB: it
    /// reaches the page whole on every system, Android's too, and a backlog
    /// of that size does not make the page connect again.
    #[tokio::test]
    async fn a_very_large_snapshot_is_kept_whole_on_every_system() {
        assert_eq!(KEPT_BYTES, 64 << 20);
        let link = Link::new();
        let large = format!(
            r#"{{"t":"snap","sub":7,"seq":0,"data":"{}"}}"#,
            "x".repeat(40 << 20)
        );
        link.push(large.clone());
        link.push("2".into());
        let reply = messages(link.take(0, Duration::ZERO, || false, &Screen::new()).await);
        assert_eq!(reply["downs"][0]["t"], "snap");
        assert_eq!(
            reply["downs"][0]["data"].as_str().map(str::len),
            Some(40 << 20)
        );
    }

    #[tokio::test]
    async fn one_oversized_snapshot_does_not_lose_other_answers() {
        let link = Link::new();
        link.push("1".into());
        link.push(format!(
            r#"{{"t":"snap","sub":7,"seq":0,"data":"{}"}}"#,
            "x".repeat(KEPT_BYTES)
        ));
        link.push("3".into());
        let reply = messages(link.take(0, Duration::ZERO, || false, &Screen::new()).await);
        assert_eq!(reply["downs"][0], 1);
        assert_eq!(reply["downs"][1]["t"], "end");
        assert_eq!(reply["downs"][1]["sub"], 7);
        assert_eq!(reply["downs"][2], 3);
    }

    #[test]
    fn queries_are_read() {
        let query = Some("connection=7&after=12&key=k-1");
        assert_eq!(query_number(query, "after"), Some(12));
        assert_eq!(query_number(query, "connection"), Some(7));
        assert_eq!(query_text(query, "key"), Some("k-1"));
        assert_eq!(query_number(query, "missing"), None);
    }

    #[test]
    fn prompt_wait_fits_within_the_pages_reply_deadline() {
        assert!(wait_for(true) < Duration::from_secs(30));
        assert_eq!(wait_for(true), PROMPT_WAIT);
        #[cfg(not(target_os = "android"))]
        assert_eq!(wait_for(false), Duration::from_secs(50));
    }

    #[tokio::test]
    async fn closing_a_link_wakes_waiting_takes_and_drops_kept_messages() {
        let link = std::sync::Arc::new(Link::new());
        let screen = std::sync::Arc::new(Screen::new());
        link.push("\"kept\"".into());
        assert!(link.down.lock().unwrap().kept_bytes > 0);

        let on_screen = tokio::spawn({
            let (link, screen) = (link.clone(), screen.clone());
            async move { link.take(1, WAIT, || false, &screen).await }
        });
        let off_screen = tokio::spawn({
            let (link, screen) = (link.clone(), screen.clone());
            async move { link.take(1, WAIT, || true, &screen).await }
        });
        tokio::task::yield_now().await;

        link.close();
        assert_eq!(link.down.lock().unwrap().kept_bytes, 0);
        assert_eq!(
            tokio::time::timeout(Duration::from_millis(200), on_screen)
                .await
                .expect("on-screen take did not wake on close")
                .unwrap(),
            Taken::Closed
        );
        assert_eq!(
            tokio::time::timeout(Duration::from_millis(200), off_screen)
                .await
                .expect("off-screen take did not wake on close")
                .unwrap(),
            Taken::Closed
        );
        link.push("\"after-close\"".into());
        assert_eq!(link.down.lock().unwrap().kept_bytes, 0);
        assert_eq!(
            link.take(0, Duration::ZERO, || false, &screen).await,
            Taken::Closed
        );
    }
}
