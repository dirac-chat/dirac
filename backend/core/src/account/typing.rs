//! The user's own typing notices.
//!
//! A start goes through the SDK's `Room::typing_notice`, which sends one only
//! when its last one is more than 3 seconds old and announces 4 seconds each
//! time. The web client asks for a renewal every 3.5 seconds while the user
//! types, which that rule always lets through, so the two never disagree.
//!
//! A stop goes out here directly. The SDK drops a stop once its notice is
//! more than 4 seconds old, but a homeserver may show the user typing for
//! longer than it was asked to (Continuwuity and Tuwunel keep a notice at
//! least 15 seconds). The SDK's own stop is asked for right after, so that
//! the SDK forgets its start and lets the next one through at once. When its
//! start is under 4 seconds old the SDK sends that stop too, so the homeserver
//! then gets it twice.
//!
//! The user stops typing when the web client says so (a message sent, the
//! composer emptied) or when no renewal came for 5 seconds. A room's notices
//! go out one at a time, in the order they were asked for, and a stop is
//! dropped when a start was asked for after it (or, for the stop that follows
//! a start, after that start): it never ends a newer notice, from the same
//! page or from another tab. A stop the web client asked for that fails is
//! tried again a few times, and does not cancel the stop that follows the
//! start, so a short outage does not leave the user shown as typing.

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
        api::client::typing::create_typing_event::v3::{Request, Typing},
    },
    sleep::sleep,
};

use super::Tasks;
use crate::error::{Context, Result};

/// How long after the last start the user is said to have stopped typing.
/// v1.9.3 waited as long.
const STOP_AFTER: Duration = Duration::from_secs(5);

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
            let stopped = notices
                .stop(asked, |typing| send(room.clone(), typing))
                .await;
            if stopped.is_err() {
                let room = room.clone();
                tasks.spawn_tracked(async move {
                    let retried = retry_stop(&notices, asked, &RETRY_STOP_AFTER, |typing| {
                        send(room.clone(), typing)
                    })
                    .await;
                    if let Err(error) = retried {
                        tracing::debug!(room_id = %room.room_id(), %error.message, "could not end the typing notice");
                    }
                });
            }
            return stopped;
        }
        let started = notices
            .start(asked, |typing| send(room.clone(), typing))
            .await;
        // Also after a start that failed: an earlier one may still be shown.
        let room = room.clone();
        tasks.spawn_tracked(async move {
            sleep(STOP_AFTER).await;
            let stopped = notices.stop(asked, |typing| send(room.clone(), typing)).await;
            if let Err(error) = stopped {
                tracing::debug!(room_id = %room.room_id(), %error.message, "could not end the typing notice");
            }
        });
        started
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

/// Sends a start through the SDK, or a stop past it (see the module).
async fn send(room: Room, typing: bool) -> Result<()> {
    if typing {
        return room
            .typing_notice(true)
            .await
            .context("sending the typing notice");
    }
    let request = Request::new(
        room.own_user_id().to_owned(),
        room.room_id().to_owned(),
        Typing::No,
    );
    room.client()
        .send(request)
        .await
        .context("ending the typing notice")?;
    room.typing_notice(false)
        .await
        .context("ending the typing notice")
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

/// One room's typing notices.
#[derive(Default)]
struct Notices {
    /// How many starts and stops were asked for.
    asked: AtomicU64,
    /// The number of the latest start asked for.
    last_start: AtomicU64,
    /// Held while a notice goes out. True while a start went out and no stop
    /// after it.
    shown: tokio::sync::Mutex<bool>,
}

impl Notices {
    /// Records that a start or a stop was asked for, and returns its number.
    fn ask(&self, typing: bool) -> u64 {
        let asked = self.asked.fetch_add(1, Ordering::SeqCst) + 1;
        if typing {
            self.last_start.fetch_max(asked, Ordering::SeqCst);
        }
        asked
    }

    fn latest(&self) -> u64 {
        self.asked.load(Ordering::SeqCst)
    }

    /// Sends the start numbered `asked`, unless something was asked for
    /// since: a newer start does its work, and a newer stop would end it.
    async fn start<F, S>(&self, asked: u64, send: F) -> Result<()>
    where
        F: FnOnce(bool) -> S,
        S: Future<Output = Result<()>>,
    {
        let mut shown = self.shown.lock().await;
        if self.latest() != asked {
            return Ok(());
        }
        send(true).await?;
        *shown = true;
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
        if !*shown || self.last_start.load(Ordering::SeqCst) > since {
            return Ok(());
        }
        send(false).await?;
        *shown = false;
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
        assert_eq!(*sent.lock().unwrap(), [true, true]);
        notices.stop(second, &send).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true, true, false]);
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
        assert_eq!(*sent.lock().unwrap(), [true, true]);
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
