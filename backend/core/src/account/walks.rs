//! Reads of a room's history, or of the homeserver's record of
//! notifications, that the app makes by itself, page by page: one of a kind
//! at a time for each room, and after one that failed or was given up, none
//! for at least as long as its last page had run, a minute at most. A
//! homeserver goes on with a request nobody waits for any more, so asking
//! again at once would have it do the same work twice at a time. What the user
//! asks for (an earlier page, a jump, a look for mentions) waits for none of
//! them.

use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};

use matrix_sdk::{
    Client,
    config::RequestConfig,
    ruma::{OwnedRoomId, OwnedUserId, RoomId, UserId, time::Instant},
    sleep::sleep,
};

use crate::error::{passing_sdk, resend_pause, still_at_work};

/// How long a page waits out a homeserver that refuses requests for a while.
const REFUSAL_PATIENCE: Duration = Duration::from_secs(20);

/// What is read page by page.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Read {
    /// A room's history (`/messages`), for what notifies.
    History(OwnedRoomId),
    /// A room's history around a read position, to place it: the user's
    /// reading waits for that, so not for what notifies.
    Order(OwnedRoomId),
    /// The replies of a room's threads (`/relations`).
    Replies(OwnedRoomId),
    /// The account's record of notifications (`/notifications`).
    Record,
}

/// When the next walk may start, held by the one under way.
type Turn = Arc<tokio::sync::Mutex<Option<Instant>>>;

fn turn(user_id: &UserId, read: Read) -> Turn {
    static TURNS: LazyLock<Mutex<HashMap<(OwnedUserId, Read), Turn>>> =
        LazyLock::new(Default::default);
    let mut turns = TURNS.lock().unwrap();
    // Those nobody holds or waits for and whose pause is over say nothing.
    turns.retain(|_, turn| {
        Arc::strong_count(turn) > 1
            || turn
                .try_lock()
                .is_ok_and(|until| until.is_some_and(|until| until > Instant::now()))
    });
    turns.entry((user_id.to_owned(), read)).or_default().clone()
}

/// A walk under way. Dropped without `finish`, because a request failed or
/// the walk was given up, it keeps the next one waiting as long as the page
/// that was not answered ran.
pub(super) struct Walk {
    until: tokio::sync::OwnedMutexGuard<Option<Instant>>,
    /// When the page under way was asked for.
    asked: Instant,
    finished: bool,
}

impl Walk {
    /// Waits for the walk under way, and for the pause after a failed one.
    async fn begin(user_id: &UserId, read: Read) -> Self {
        let until = turn(user_id, read).lock_owned().await;
        if let Some(at) = *until {
            sleep(at.saturating_duration_since(Instant::now())).await;
        }
        Self::start(until)
    }

    /// Waits for the walk under way. `None` during the pause after a failed
    /// one: what it would have told is not known now.
    async fn try_begin(user_id: &UserId, read: Read) -> Option<Self> {
        let until = turn(user_id, read).lock_owned().await;
        if until.is_some_and(|at| at > Instant::now()) {
            return None;
        }
        Some(Self::start(until))
    }

    fn start(until: tokio::sync::OwnedMutexGuard<Option<Instant>>) -> Self {
        Self {
            until,
            asked: Instant::now(),
            finished: false,
        }
    }

    #[cfg(any(test, not(target_family = "wasm")))]
    pub(super) async fn of_history(user_id: &UserId, room_id: &RoomId) -> Self {
        Self::begin(user_id, Read::History(room_id.to_owned())).await
    }

    pub(super) async fn try_of_history(user_id: &UserId, room_id: &RoomId) -> Option<Self> {
        Self::try_begin(user_id, Read::History(room_id.to_owned())).await
    }

    pub(super) async fn try_of_order(user_id: &UserId, room_id: &RoomId) -> Option<Self> {
        Self::try_begin(user_id, Read::Order(room_id.to_owned())).await
    }

    pub(super) async fn of_replies(user_id: &UserId, room_id: &RoomId) -> Self {
        Self::begin(user_id, Read::Replies(room_id.to_owned())).await
    }

    pub(super) async fn of_record(user_id: &UserId) -> Self {
        Self::begin(user_id, Read::Record).await
    }

    pub(super) async fn try_of_record(user_id: &UserId) -> Option<Self> {
        Self::try_begin(user_id, Read::Record).await
    }

    /// The homeserver answered a page, and the walk goes on.
    pub(super) fn answered(&mut self) {
        self.asked = Instant::now();
    }

    /// The homeserver answered everything the walk asked.
    pub(super) fn finish(mut self) {
        self.finished = true;
    }
}

impl Drop for Walk {
    fn drop(&mut self) {
        let now = Instant::now();
        let ran = now.saturating_duration_since(self.asked);
        *self.until = (!self.finished).then(|| now + still_at_work(ran));
    }
}

/// How a page of a walk is asked for: once. Only a homeserver that refuses
/// it for a while, and so did no work for it, is asked again.
pub(super) fn page_config(client: &Client) -> RequestConfig {
    client
        .request_config()
        .disable_retry()
        .patient_with_refusals(REFUSAL_PATIENCE)
        .costly()
}

/// The waits before a page something waits for is asked for again after an
/// error that may pass; each is at least as long as the page ran.
#[cfg(not(test))]
const PASSING: [Duration; 2] = [Duration::from_secs(1), Duration::from_secs(5)];
#[cfg(test)]
const PASSING: [Duration; 2] = [Duration::from_millis(1), Duration::from_millis(20)];

/// What `ask` reads of the homeserver, asked for a few times where it fails
/// for the moment ([`passing_sdk`]): the SDK sends such a request once.
pub(super) async fn asked_again<T, F>(ask: impl Fn() -> F) -> matrix_sdk::Result<T>
where
    F: Future<Output = matrix_sdk::Result<T>>,
{
    let mut pauses = PASSING.iter();
    loop {
        let asked = Instant::now();
        let error = match ask().await {
            Err(error) if passing_sdk(&error) => error,
            answer => return answer,
        };
        let Some(pause) = pauses.next() else {
            return Err(error);
        };
        let ran = Instant::now().saturating_duration_since(asked);
        sleep(resend_pause(*pause, ran)).await;
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::{
        ruma::{room_id, user_id},
        timeout::timeout,
    };

    use super::*;

    /// The pages that were answered do not count towards the pause after the
    /// one that was not.
    #[tokio::test]
    async fn a_pause_is_as_long_as_the_unanswered_page_ran() {
        let (me, room) = (
            user_id!("@me:walks.example"),
            room_id!("!yard:walks.example"),
        );
        let mut walk = Walk::try_of_history(me, room).await.expect("the first");
        sleep(Duration::from_millis(400)).await;
        walk.answered();
        drop(walk);
        sleep(Duration::from_millis(100)).await;
        assert!(Walk::try_of_history(me, room).await.is_some());
    }

    /// A page under way as the computer went to sleep fails as it wakes. On
    /// some systems the clock says then that it ran all the while: the next
    /// walk does not wait for as long.
    #[tokio::test]
    async fn the_time_asleep_is_no_pause() {
        let (me, room) = (
            user_id!("@me:walks.example"),
            room_id!("!attic:walks.example"),
        );
        let mut walk = Walk::try_of_order(me, room).await.expect("the first");
        // As if asked for before that. No further back: some clocks begin as
        // the computer starts.
        walk.asked -= Duration::from_secs(10 * 60);
        drop(walk);
        let until = *turn(me, Read::Order(room.to_owned())).lock().await;
        let pause = until
            .expect("a pause")
            .saturating_duration_since(Instant::now());
        assert!(pause <= Duration::from_secs(60), "{pause:?}");
    }

    /// Judging a notification reads the room's history for up to 20 seconds,
    /// and after one that failed the next waits as long: placing what the
    /// user reads waits for neither.
    #[tokio::test]
    async fn placing_a_read_waits_for_no_other_walk() {
        let (me, room) = (
            user_id!("@me:walks.example"),
            room_id!("!hall:walks.example"),
        );
        let soon = Duration::from_secs(1);
        let judging = Walk::try_of_history(me, room).await.expect("the first");
        let placing = timeout(Walk::try_of_order(me, room), soon).await;
        placing
            .expect("waits for nothing")
            .expect("a turn")
            .finish();
        sleep(Duration::from_millis(50)).await;
        // Given up: the homeserver may still be at work on it.
        drop(judging);
        assert!(Walk::try_of_history(me, room).await.is_none());
        assert!(Walk::try_of_order(me, room).await.is_some());
    }
}
