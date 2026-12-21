//! Reads of a room's history, or of the homeserver's record of
//! notifications, that go page by page: one at a time for each room, and
//! after one that failed or was given up, none for at least as long as it
//! had run. A homeserver goes on with a request nobody waits for any more,
//! so asking again at once would have it do the same work twice at a time.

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

/// How long a page waits out a homeserver that refuses requests for a while.
const REFUSAL_PATIENCE: Duration = Duration::from_secs(20);

/// What is read page by page.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Read {
    /// A room's history (`/messages`).
    History(OwnedRoomId),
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
/// the walk was given up, it keeps the next one waiting as long as it ran.
pub(super) struct Walk {
    until: tokio::sync::OwnedMutexGuard<Option<Instant>>,
    started: Instant,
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
            started: Instant::now(),
            finished: false,
        }
    }

    pub(super) async fn of_history(user_id: &UserId, room_id: &RoomId) -> Self {
        Self::begin(user_id, Read::History(room_id.to_owned())).await
    }

    pub(super) async fn try_of_history(user_id: &UserId, room_id: &RoomId) -> Option<Self> {
        Self::try_begin(user_id, Read::History(room_id.to_owned())).await
    }

    pub(super) async fn of_replies(user_id: &UserId, room_id: &RoomId) -> Self {
        Self::begin(user_id, Read::Replies(room_id.to_owned())).await
    }

    pub(super) async fn try_of_record(user_id: &UserId) -> Option<Self> {
        Self::try_begin(user_id, Read::Record).await
    }

    /// The homeserver answered everything the walk asked.
    pub(super) fn finish(mut self) {
        self.finished = true;
    }
}

impl Drop for Walk {
    fn drop(&mut self) {
        let now = Instant::now();
        *self.until = (!self.finished).then(|| now + now.saturating_duration_since(self.started));
    }
}

/// How a page of a walk is asked for: once. Only a homeserver that refuses
/// it for a while, and so did no work for it, is asked again.
pub(super) fn page_config(client: &Client) -> RequestConfig {
    client
        .request_config()
        .disable_retry()
        .patient_with_refusals(REFUSAL_PATIENCE)
}
