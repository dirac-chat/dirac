//! The user's own typing notices.
//!
//! A start announces [`SHOWN_FOR`]. The web client asks for a renewal every
//! 3.5 seconds while the user types; one goes to the homeserver only when the
//! last start is [`RENEW_AFTER`] old, as each is a request, and wakes the
//! syncs of everyone in the room. Notices go out here rather than through the
//! SDK's `Room::typing_notice`, which announces 4 seconds at a time and drops
//! a stop once its notice is older than that.
//!
//! The first notice waits until the user has typed for [`TYPED_FOR`]: a word
//! written and sent sooner is there itself about when the notice would be,
//! and costs no notice, nor the stop after it.
//!
//! The user stops typing when the web client says so (a message sent, the
//! composer emptied) or when no renewal came for 5 seconds. A room's notices
//! go out one at a time, in the order they were asked for, and a stop is
//! dropped when a start was asked for after it (or, for the stop that follows
//! a start, after that start). A stop that fails is tried again a few times,
//! so a short outage does not leave the user shown as typing; whoever asks
//! for a stop meanwhile leaves it to those tries. A start the homeserver
//! refused is none: nothing is stopped for it.

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use matrix_sdk::{
    Room,
    ruma::{
        OwnedRoomId, RoomId,
        api::client::typing::create_typing_event::v3::{Request, Typing, TypingInfo},
        time::Instant,
    },
    sleep::sleep,
};

use dirac_protocol::BackendError;

use super::Tasks;
use crate::error::{Context, Result};

/// How long the user types before the room is told.
const TYPED_FOR: Duration = Duration::from_millis(1500);

/// How long after the last start the user is said to have stopped typing.
/// v1.9.3 waited as long.
const STOP_AFTER: Duration = Duration::from_secs(5);

/// How long the homeserver is asked to show the user typing after a start. A
/// stop ends it sooner; this is for a stop that never arrives.
const SHOWN_FOR: Duration = Duration::from_secs(30);

/// How old the last start must be for a renewal to go out: the one after it
/// comes less than [`STOP_AFTER`] later, which leaves it over 10 seconds of
/// [`SHOWN_FOR`] to arrive on a slow homeserver.
const RENEW_AFTER: Duration = Duration::from_secs(14);

/// When a stop that failed is tried again, after the first try.
const RETRY_STOP_AFTER: [Duration; 3] = [
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(4),
];

/// The typing notices of each room.
#[derive(Default)]
pub(crate) struct OwnTyping(Mutex<HashMap<OwnedRoomId, Arc<Notices>>>);

impl OwnTyping {
    /// Tells the room that the user types, or that they stopped. A start
    /// also sets the stop that follows when no renewal comes; its task is
    /// kept with the account's.
    pub(crate) async fn set(&self, room: &Room, typing: bool, tasks: &Tasks) -> Result<()> {
        let notices = self.of(room.room_id());
        let asked = notices.ask(typing);
        if !typing {
            let Some(ending) = notices.ending(asked) else {
                return Ok(());
            };
            let stopped = notices
                .stop(asked, |typing| send(room.clone(), typing))
                .await;
            if stopped.is_err() {
                tasks.spawn_tracked(retry_stop_of(room.clone(), notices, ending));
            }
            return stopped;
        }
        // Whatever becomes of this start: an earlier one may still be shown,
        // whose own stop this one replaces.
        tasks.spawn_tracked({
            let (room, notices) = (room.clone(), notices.clone());
            async move {
                sleep(STOP_AFTER).await;
                let Some(ending) = notices.ending(asked) else {
                    return;
                };
                let stopped = notices
                    .stop(asked, |typing| send(room.clone(), typing))
                    .await;
                if stopped.is_err() {
                    retry_stop_of(room, notices, ending).await;
                }
            }
        });
        // One that waited out a pause the homeserver asked for says nothing
        // of now: a renewal does, if the user still types.
        notices.typed().await;
        let from = Instant::now();
        let url = typing_url(room);
        room.client().http_client().may_send("PUT", &url).await;
        if Instant::now().saturating_duration_since(from) >= STOP_AFTER {
            return Ok(());
        }
        notices
            .start(asked, |typing| send(room.clone(), typing))
            .await
    }

    fn of(&self, room_id: &RoomId) -> Arc<Notices> {
        self.0
            .lock()
            .unwrap()
            .entry(room_id.to_owned())
            .or_default()
            .clone()
    }
}

/// Where the room's notices go, as the homeserver's pauses know it.
fn typing_url(room: &Room) -> url::Url {
    let mut url = room.client().homeserver();
    url.set_path(&format!(
        "/_matrix/client/v3/rooms/{}/typing/{}",
        room.room_id(),
        room.own_user_id()
    ));
    url
}

/// Sends a start or a stop.
async fn send(room: Room, typing: bool) -> Result<()> {
    let (state, context) = if typing {
        (
            Typing::Yes(TypingInfo::new(SHOWN_FOR)),
            "sending the typing notice",
        )
    } else {
        (Typing::No, "ending the typing notice")
    };
    let request = Request::new(
        room.own_user_id().to_owned(),
        room.room_id().to_owned(),
        state,
    );
    room.client().send(request).await.context(context)?;
    Ok(())
}

/// Tries a stop of the room's notice that failed again ([`retry_stop`]).
async fn retry_stop_of(room: Room, notices: Arc<Notices>, ending: Ending) {
    let retried = retry_stop(&notices, ending.since, &RETRY_STOP_AFTER, |typing| {
        send(room.clone(), typing)
    })
    .await;
    if let Err(error) = retried {
        tracing::debug!(room_id = %room.room_id(), %error.message, "could not end the typing notice");
    }
}

/// Tries a stop that failed again after each of `delays`, until it is sent
/// or no longer needed (see `Notices::stop`).
async fn retry_stop<F, S>(notices: &Notices, since: u64, delays: &[Duration], send: F) -> Result<()>
where
    F: Fn(bool) -> S,
    S: Future<Output = Result<()>>,
{
    let mut result = Ok(());
    for delay in delays {
        sleep(*delay).await;
        result = notices.stop(since, &send).await;
        if result.is_ok() {
            break;
        }
    }
    result
}

/// Whether the homeserver answered that it does not take the notice, rather
/// than not at all or with an error of a server in front of it.
fn refused(error: &BackendError) -> bool {
    error
        .matrix
        .as_ref()
        .is_some_and(|matrix| matches!(matrix.status, 400..=499) && matrix.status != 408)
}

/// The tries of one stop, from the first to the last ([`Notices::ending`]).
struct Ending {
    notices: Arc<Notices>,
    since: u64,
}

impl Drop for Ending {
    fn drop(&mut self) {
        let mut ending = self.notices.ending.lock().unwrap();
        if *ending == Some(self.since) {
            *ending = None;
        }
    }
}

/// One room's typing notices.
#[derive(Default)]
struct Notices {
    /// How many starts and stops were asked for.
    asked: AtomicU64,
    /// The number of the latest start asked for.
    last_start: AtomicU64,
    /// The number of the stop being tried, if any.
    ending: Mutex<Option<u64>>,
    /// Since when the user types: the first start since they last stopped.
    since: Mutex<Option<Instant>>,
    /// Held while a notice goes out.
    shown: tokio::sync::Mutex<Shown>,
}

/// What the homeserver was last told.
#[derive(Default)]
struct Shown {
    /// A start went out, answered or not, and no stop after it.
    typing: bool,
    /// When the last start went out, while the homeserver surely shows it:
    /// not once a stop was tried, which may have arrived unanswered.
    started: Option<Instant>,
}

impl Notices {
    /// Records that a start or a stop was asked for, and returns its number.
    fn ask(&self, typing: bool) -> u64 {
        let asked = self.asked.fetch_add(1, Ordering::SeqCst) + 1;
        if typing {
            self.last_start.fetch_max(asked, Ordering::SeqCst);
        }
        let mut since = self.since.lock().unwrap();
        *since = typing.then(|| since.unwrap_or_else(Instant::now));
        asked
    }

    /// Waits until the user has typed for [`TYPED_FOR`], from the first start
    /// on, or stopped.
    async fn typed(&self) {
        let since = *self.since.lock().unwrap();
        if let Some(since) = since {
            sleep(TYPED_FOR.saturating_sub(since.elapsed())).await;
        }
    }

    fn latest(&self) -> u64 {
        self.asked.load(Ordering::SeqCst)
    }

    /// Begins the tries of the stop `since` (see [`Self::stop`]), unless
    /// others that end the same start are under way.
    fn ending(self: &Arc<Self>, since: u64) -> Option<Ending> {
        let mut ending = self.ending.lock().unwrap();
        if ending.is_some_and(|other| other >= self.last_start.load(Ordering::SeqCst)) {
            return None;
        }
        *ending = Some(since);
        Some(Ending {
            notices: self.clone(),
            since,
        })
    }

    /// Sends the start numbered `asked`, unless something was asked for
    /// since (a newer start does its work, and a newer stop would end it), or
    /// the last one is still young.
    async fn start<F, S>(&self, asked: u64, send: F) -> Result<()>
    where
        F: FnOnce(bool) -> S,
        S: Future<Output = Result<()>>,
    {
        let mut shown = self.shown.lock().await;
        if self.latest() != asked {
            return Ok(());
        }
        let now = Instant::now();
        if shown
            .started
            .is_some_and(|at| now.saturating_duration_since(at) < RENEW_AFTER)
        {
            return Ok(());
        }
        // It may arrive though its answer does not: a stop follows it then.
        let before = std::mem::replace(&mut shown.typing, true);
        match send(true).await {
            Ok(()) => shown.started = Some(now),
            Err(error) => {
                if refused(&error) {
                    shown.typing = before;
                }
                return Err(error);
            }
        }
        Ok(())
    }

    /// Sends a stop while a start is shown, unless a start was asked for
    /// after `since`: the number of the stop asked for, or of the start that
    /// this stop follows when no renewal comes.
    async fn stop<F, S>(&self, since: u64, send: F) -> Result<()>
    where
        F: FnOnce(bool) -> S,
        S: Future<Output = Result<()>>,
    {
        let mut shown = self.shown.lock().await;
        if self.last_start.load(Ordering::SeqCst) > since {
            return Ok(());
        }
        *self.since.lock().unwrap() = None;
        if !shown.typing {
            return Ok(());
        }
        shown.started = None;
        send(false).await?;
        shown.typing = false;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use dirac_protocol::{BackendError, ErrorCode};

    use super::*;

    /// What the homeserver was told: a start is `true`.
    type Told = Arc<Mutex<Vec<bool>>>;

    /// A homeserver that records what it is told.
    fn sent() -> (Told, impl Fn(bool) -> std::future::Ready<Result<()>>) {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let record = sent.clone();
        (sent, move |typing| {
            record.lock().unwrap().push(typing);
            std::future::ready(Ok(()))
        })
    }

    /// A homeserver that fails the first `fail` stops it is told.
    fn failing(fail: usize) -> (Told, impl Fn(bool) -> std::future::Ready<Result<()>>) {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let record = sent.clone();
        let failures = Arc::new(Mutex::new(fail));
        (sent, move |typing| {
            let mut failures = failures.lock().unwrap();
            if !typing && *failures > 0 {
                *failures -= 1;
                return std::future::ready(Err(BackendError::new(ErrorCode::Network, "offline")));
            }
            record.lock().unwrap().push(typing);
            std::future::ready(Ok(()))
        })
    }

    /// Words typed and sent within a moment cost no notice at all; one that
    /// takes longer is told once, though renewals come meanwhile, and ended
    /// once.
    #[tokio::test]
    async fn a_short_message_costs_no_notice() {
        let notices = Arc::new(Notices::default());
        let (sent, send) = sent();
        let send = Arc::new(send);
        let types = |notices: &Arc<Notices>| {
            let (notices, send) = (notices.clone(), send.clone());
            let asked = notices.ask(true);
            tokio::spawn(async move {
                notices.typed().await;
                notices.start(asked, &*send).await.unwrap();
            })
        };
        let mut starts = Vec::new();
        for _ in 0..5 {
            starts.push(types(&notices));
            sleep(Duration::from_millis(50)).await;
            let stop = notices.ask(false);
            notices.stop(stop, &*send).await.unwrap();
        }
        for start in starts {
            start.await.unwrap();
        }
        assert!(sent.lock().unwrap().is_empty(), "{sent:?}");

        // Renewals sooner than that put nothing off.
        let from = Instant::now();
        let first = types(&notices);
        sleep(TYPED_FOR / 2).await;
        let renewal = types(&notices);
        first.await.unwrap();
        renewal.await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true]);
        assert!(from.elapsed() < TYPED_FOR + TYPED_FOR / 4);
        let stop = notices.ask(false);
        notices.stop(stop, &*send).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true, false]);
    }

    #[tokio::test]
    async fn the_stop_after_a_start_does_not_end_a_newer_one() {
        let notices = Notices::default();
        let (sent, send) = sent();
        let first = notices.ask(true);
        notices.start(first, &send).await.unwrap();
        let second = notices.ask(true);
        notices.start(second, &send).await.unwrap();
        // The first start's stop comes due while the second is shown.
        notices.stop(first, &send).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true]);
        notices.stop(second, &send).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true, false]);
    }

    #[tokio::test]
    async fn a_renewal_goes_out_only_once_the_last_start_is_old() {
        let notices = Notices::default();
        let (sent, send) = sent();
        for _ in 0..3 {
            let start = notices.ask(true);
            notices.start(start, &send).await.unwrap();
        }
        assert_eq!(*sent.lock().unwrap(), [true]);
        let old = Instant::now().checked_sub(RENEW_AFTER).unwrap();
        notices.shown.lock().await.started = Some(old);
        let start = notices.ask(true);
        notices.start(start, &send).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true, true]);
        // Typing again after a stop is told at once.
        let stop = notices.ask(false);
        notices.stop(stop, &send).await.unwrap();
        let start = notices.ask(true);
        notices.start(start, &send).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true, true, false, true]);
    }

    #[tokio::test]
    async fn a_stop_asked_for_goes_out_once_and_the_pending_one_then_has_nothing_to_end() {
        let notices = Notices::default();
        let (sent, send) = sent();
        let start = notices.ask(true);
        notices.start(start, &send).await.unwrap();
        let stop = notices.ask(false);
        notices.stop(stop, &send).await.unwrap();
        let again = notices.ask(false);
        notices.stop(again, &send).await.unwrap();
        notices.stop(start, &send).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true, false]);
    }

    #[tokio::test]
    async fn a_start_overtaken_by_a_stop_is_not_sent() {
        let notices = Notices::default();
        let (sent, send) = sent();
        let start = notices.ask(true);
        let stop = notices.ask(false);
        // The two were asked for in this order but reached the lock the
        // other way round.
        notices.stop(stop, &send).await.unwrap();
        notices.start(start, &send).await.unwrap();
        assert!(sent.lock().unwrap().is_empty());
        let again = notices.ask(true);
        notices.start(again, &send).await.unwrap();
        notices.stop(again, &send).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true, false]);
    }

    #[tokio::test]
    async fn a_stop_overtaken_by_a_start_does_not_end_it() {
        let notices = Notices::default();
        let (sent, send) = sent();
        let first = notices.ask(true);
        notices.start(first, &send).await.unwrap();
        let stop = notices.ask(false);
        let start = notices.ask(true);
        notices.start(start, &send).await.unwrap();
        notices.stop(stop, &send).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true]);
    }

    /// The homeserver may have a start whose answer was lost: the stop is
    /// sent, and the next renewal goes out at once.
    #[tokio::test]
    async fn a_start_without_an_answer_is_ended_too() {
        let notices = Notices::default();
        let (sent, send) = sent();
        let lost = |_| std::future::ready(Err(BackendError::new(ErrorCode::Network, "lost")));
        let start = notices.ask(true);
        assert!(notices.start(start, lost).await.is_err());
        let again = notices.ask(true);
        notices.start(again, &send).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true]);
        let notices = Notices::default();
        let start = notices.ask(true);
        assert!(notices.start(start, lost).await.is_err());
        notices.stop(start, &send).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true, false]);
    }

    /// Unless an earlier one is still shown.
    #[tokio::test]
    async fn a_refused_start_is_not_ended() {
        let refuse = |_| {
            let mut error = BackendError::new(ErrorCode::Matrix, "not in the room");
            error.matrix = Some(dirac_protocol::MatrixErrorInfo {
                errcode: "M_FORBIDDEN".to_owned(),
                status: 403,
                retry_after_ms: None,
            });
            std::future::ready(Err(error))
        };
        let notices = Notices::default();
        let (sent, send) = sent();
        let start = notices.ask(true);
        assert!(notices.start(start, refuse).await.is_err());
        notices.stop(start, &send).await.unwrap();
        assert!(sent.lock().unwrap().is_empty());

        let start = notices.ask(true);
        notices.start(start, &send).await.unwrap();
        notices.shown.lock().await.started = Instant::now().checked_sub(RENEW_AFTER);
        let renewal = notices.ask(true);
        assert!(notices.start(renewal, refuse).await.is_err());
        notices.stop(renewal, &send).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true, false]);
    }

    #[test]
    fn one_stop_is_tried_at_a_time() {
        let notices = Arc::new(Notices::default());
        let start = notices.ask(true);
        let stop = notices.ask(false);
        let ending = notices.ending(stop).expect("the first");
        // The stop that follows the start comes due, and another is asked for.
        assert!(notices.ending(start).is_none());
        assert!(notices.ending(notices.ask(false)).is_none());
        // One for an earlier start is no reason to leave out a newer one's.
        let start = notices.ask(true);
        let newer = notices.ending(start).expect("ends the newer start");
        drop(ending);
        assert!(notices.ending(notices.ask(false)).is_none());
        drop(newer);
        assert!(notices.ending(start).is_some());
    }

    #[tokio::test]
    async fn a_failed_stop_leaves_the_pending_one_to_end_the_notice() {
        let notices = Notices::default();
        let (sent, send) = failing(1);
        let start = notices.ask(true);
        notices.start(start, &send).await.unwrap();
        let stop = notices.ask(false);
        assert!(notices.stop(stop, &send).await.is_err());
        // The stop that follows the start comes due.
        notices.stop(start, &send).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true, false]);
    }

    #[tokio::test]
    async fn a_failed_stop_is_tried_again_until_it_is_sent() {
        let notices = Notices::default();
        let (sent, send) = failing(2);
        let start = notices.ask(true);
        notices.start(start, &send).await.unwrap();
        let stop = notices.ask(false);
        assert!(notices.stop(stop, &send).await.is_err());
        let delays = [Duration::ZERO; 3];
        retry_stop(&notices, stop, &delays, &send).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true, false]);
    }

    #[tokio::test]
    async fn a_failed_stop_is_not_tried_again_over_a_newer_start() {
        let notices = Notices::default();
        let (sent, send) = failing(1);
        let start = notices.ask(true);
        notices.start(start, &send).await.unwrap();
        let stop = notices.ask(false);
        assert!(notices.stop(stop, &send).await.is_err());
        let again = notices.ask(true);
        notices.start(again, &send).await.unwrap();
        retry_stop(&notices, stop, &[Duration::ZERO], &send)
            .await
            .unwrap();
        assert_eq!(*sent.lock().unwrap(), [true, true]);
    }

    /// Someone who types on stays shown: the last renewal that may go out
    /// has time to arrive on a slow homeserver.
    #[test]
    fn a_renewal_has_time_to_arrive() {
        let latest = RENEW_AFTER + STOP_AFTER;
        assert!(SHOWN_FOR >= latest + Duration::from_secs(10));
    }

    /// The stop that follows a start when no renewal comes is tried again
    /// too: nothing else would end the notice.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_stop_after_the_last_start_is_tried_again() {
        let (told, room, account, active, dir) = in_a_room(|before| match before {
            // The SDK does not try this one again itself.
            1 => (
                400,
                serde_json::json!({ "errcode": "M_UNKNOWN", "error": "busy" }),
            ),
            _ => (200, serde_json::json!({})),
        })
        .await;
        let typing = OwnTyping::default();
        typing.set(&room, true, &active.tasks).await.unwrap();
        for _ in 0..100 {
            if told.lock().unwrap().len() == 3 {
                break;
            }
            sleep(Duration::from_millis(100)).await;
        }
        assert_eq!(*told.lock().unwrap(), [true, false, false]);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The room, an account in it, and what the homeserver was told of its
    /// typing. `answer`: to a notice, by how many came before it.
    async fn in_a_room(
        answer: impl Fn(usize) -> (u16, serde_json::Value) + Send + Sync + 'static,
    ) -> (
        Told,
        Room,
        crate::account::AccountBackend,
        Arc<crate::account::Active>,
        std::path::PathBuf,
    ) {
        use matrix_sdk::ruma::RoomId;
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let told = Told::default();
        let heard = told.clone();
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            if received.method == "POST" && received.path.contains("/join") {
                return Some((200, json!({ "room_id": HALL })));
            }
            if !received.path.contains("/typing/") {
                return None;
            }
            let mut told = heard.lock().unwrap();
            told.push(received.body["typing"] == true);
            Some(answer(told.len() - 1))
        })
        .await;
        let room = active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        (told, room, account, active, dir)
    }

    /// The stop asked for and the one that follows the start both find a
    /// homeserver that refuses them: it hears of one, four times.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stop_refused_again_and_again_is_one_series() {
        let (told, room, account, active, dir) = in_a_room(|before| match before {
            0 => (200, serde_json::json!({})),
            _ => (
                400,
                serde_json::json!({ "errcode": "M_UNKNOWN", "error": "busy" }),
            ),
        })
        .await;
        let typing = OwnTyping::default();
        typing.set(&room, true, &active.tasks).await.unwrap();
        assert!(typing.set(&room, false, &active.tasks).await.is_err());
        // The tries end after 7 seconds; those of a second stop would go on.
        sleep(STOP_AFTER + Duration::from_secs(4)).await;
        assert_eq!(*told.lock().unwrap(), [true, false, false, false, false]);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A renewal the homeserver's pause held back until it said nothing of
    /// now replaced the earlier start's stop: its own ends the notice.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_renewal_held_back_does_not_leave_the_notice_standing() {
        let (told, room, account, active, dir) = in_a_room(|_| (200, serde_json::json!({}))).await;
        let typing = OwnTyping::default();
        typing.set(&room, true, &active.tasks).await.unwrap();
        let http = room.client();
        let http = http.http_client();
        http.answered(&typing_url(&room), Instant::now(), 503, Some(b"6"), b"");
        typing.set(&room, true, &active.tasks).await.unwrap();
        for _ in 0..80 {
            if told.lock().unwrap().len() > 1 {
                break;
            }
            sleep(Duration::from_millis(100)).await;
        }
        assert_eq!(*told.lock().unwrap(), [true, false]);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn completed_typing_timers_release_their_handles() {
        let tasks = Tasks::default();
        for _ in 0..100 {
            let (done, signal) = tokio::sync::oneshot::channel();
            tasks.spawn_tracked(async move {
                done.send(()).unwrap();
            });
            signal.await.unwrap();
            tokio::time::timeout(Duration::from_secs(1), async {
                while !tasks.watched().is_empty() {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("completed timer was retained");
        }
        tasks.spawn_tracked(std::future::pending());
        let pending = tasks.watched();
        assert_eq!(pending.len(), 1);
        tasks.stop();
        assert!(tasks.watched().is_empty());
    }
}
