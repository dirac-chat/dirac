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
//! go out one at a time, in the order they were asked for, and the stop that
//! follows a start is dropped when anything was asked for after that start:
//! it never ends a newer notice, from the same page or from another tab.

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
    executor::spawn,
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

/// The typing notices of each room.
#[derive(Default)]
pub(crate) struct OwnTyping(Mutex<HashMap<OwnedRoomId, Arc<Notices>>>);

impl OwnTyping {
    /// Tells the room that the user types, or that they stopped. A start
    /// also sets the stop that follows when no renewal comes; its task is
    /// kept with the account's.
    pub(crate) async fn set(&self, room: &Room, typing: bool, tasks: &Tasks) -> Result<()> {
        let notices = self.of(room.room_id());
        let asked = notices.ask();
        if !typing {
            return notices
                .stop(None, |typing| send(room.clone(), typing))
                .await;
        }
        let started = notices
            .start(asked, |typing| send(room.clone(), typing))
            .await;
        // Also after a start that failed: an earlier one may still be shown.
        let room = room.clone();
        tasks.keep(spawn(async move {
            sleep(STOP_AFTER).await;
            let stopped = notices.stop(Some(asked), |typing| send(room.clone(), typing)).await;
            if let Err(error) = stopped {
                tracing::debug!(room_id = %room.room_id(), %error.message, "could not end the typing notice");
            }
        }));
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

/// One room's typing notices.
#[derive(Default)]
struct Notices {
    /// How many starts and stops were asked for.
    asked: AtomicU64,
    /// Held while a notice goes out. True while a start went out and no stop
    /// after it.
    shown: tokio::sync::Mutex<bool>,
}

impl Notices {
    /// Records that a start or a stop was asked for, and returns its number.
    fn ask(&self) -> u64 {
        self.asked.fetch_add(1, Ordering::SeqCst) + 1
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

    /// Sends a stop while a start is shown. `after` is the start that set a
    /// stop for when no renewal comes; that stop is dropped when anything
    /// was asked for after its start.
    async fn stop<F, S>(&self, after: Option<u64>, send: F) -> Result<()>
    where
        F: FnOnce(bool) -> S,
        S: Future<Output = Result<()>>,
    {
        let mut shown = self.shown.lock().await;
        if !*shown || after.is_some_and(|asked| self.latest() != asked) {
            return Ok(());
        }
        send(false).await?;
        *shown = false;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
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

    #[tokio::test]
    async fn the_stop_after_a_start_does_not_end_a_newer_one() {
        let notices = Notices::default();
        let (sent, send) = sent();
        let first = notices.ask();
        notices.start(first, &send).await.unwrap();
        let second = notices.ask();
        notices.start(second, &send).await.unwrap();
        // The first start's stop comes due while the second is shown.
        notices.stop(Some(first), &send).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true, true]);
        notices.stop(Some(second), &send).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true, true, false]);
    }

    #[tokio::test]
    async fn a_stop_asked_for_goes_out_once_and_cancels_the_pending_one() {
        let notices = Notices::default();
        let (sent, send) = sent();
        let start = notices.ask();
        notices.start(start, &send).await.unwrap();
        notices.ask();
        notices.stop(None, &send).await.unwrap();
        notices.ask();
        notices.stop(None, &send).await.unwrap();
        notices.stop(Some(start), &send).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true, false]);
    }

    #[tokio::test]
    async fn a_start_overtaken_by_a_stop_is_not_sent() {
        let notices = Notices::default();
        let (sent, send) = sent();
        let start = notices.ask();
        let stop = notices.ask();
        // The two were asked for in this order but reached the lock the
        // other way round.
        notices.stop(None, &send).await.unwrap();
        notices.start(start, &send).await.unwrap();
        assert_eq!(stop, start + 1);
        assert!(sent.lock().unwrap().is_empty());
        let again = notices.ask();
        notices.start(again, &send).await.unwrap();
        notices.stop(Some(again), &send).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), [true, false]);
    }

    #[test]
    fn a_renewal_every_three_and_a_half_seconds_passes_the_sdk() {
        // The web client's `TYPING_RENEW_MS`: more than the SDK's 3 seconds
        // between starts, less than the 4 seconds a start lasts.
        let renew = Duration::from_millis(3500);
        assert!(renew > Duration::from_secs(3) && renew < Duration::from_secs(4));
        assert!(STOP_AFTER > renew);
    }
}
