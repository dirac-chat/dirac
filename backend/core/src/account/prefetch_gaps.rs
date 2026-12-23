//! What a sync left out of the rooms the media pre-fetch covers, read at once
//! so that its pictures are fetched as they would have been on arrival.
//!
//! The room list syncs a room nobody has open with its newest event only: of
//! several that came together, the others are left out (a `limited`
//! timeline), and so is everything sent while the device was off or asleep.
//! Their pictures used to wait until something read them: opening the room,
//! or the search index in the rooms it reads.
//!
//! Here the event cache's own gap is filled, the way opening the room would
//! fill it (`RoomPagination::fill_left_out`): the events are kept, the room
//! opens with them, and the pre-fetch hears of them as it hears of any gap
//! filled (`subscribe_to_filled_gaps`). Nothing is read twice: a room with a
//! built timeline is filled by it (`warm`, `gaps`), a room the search index
//! reads by the index, and a gap already filled is not asked for again (what
//! another back-pagination filled, the read receipts' say, is told of as well).
//! A room that holds nothing before its gap has only its history there
//! (Continuwuity's sync can leave out even a join), which is not read.
//!
//! The limits (approved for the pre-fetch, 2026-12-17):
//! - only while the pre-fetch is on, for the rooms it covers, and while it may
//!   fetch (not paused, within the network limit, the homeserver not strained);
//! - one read per room every `SPACING`, the first at once: what a sync leaves
//!   out meanwhile is picked up by the next one;
//! - `AT_ONCE` at a time per account, each given `PATIENCE`, then tried again
//!   later without holding up the others;
//! - after a start or a reconnection every room with a gap is looked at, the
//!   most recently active first;
//! - `BACK` messages back from the newest at most, in one or two requests
//!   (one more for each further gap the spacing let syncs leave); older ones
//!   are read when they are scrolled to.

use std::{collections::HashMap, sync::Arc, time::Duration};

use futures_util::{StreamExt, future::BoxFuture, stream::FuturesUnordered};
use matrix_sdk::{
    Client, Room, RoomState,
    event_cache::GapFill,
    ruma::{MilliSecondsSinceUnixEpoch, OwnedRoomId, UInt},
};
use matrix_sdk_ui::sync_service::State;
use tokio::{
    sync::{broadcast::error::RecvError, mpsc},
    time::Instant,
};

use super::Active;
use crate::{
    error::Context,
    prefetch::{
        gate::Outcome,
        service::{Homeserver, Service, now_ms},
    },
    util::in_own_task,
};

/// The least time between two reads of one room.
pub(crate) const SPACING: Duration = Duration::from_secs(30);
/// Reads under way at once, per account.
pub(crate) const AT_ONCE: usize = 3;
/// How long a read may take before it is given up, to be tried again.
pub(crate) const PATIENCE: Duration = Duration::from_secs(10);
/// How many messages back from the newest are read at most.
pub(crate) const BACK: usize = 100;
/// The first page: most of what a sync leaves out is a handful of messages.
const FIRST_PAGE: u16 = 20;
/// The second, when the first did not reach what was there before.
const SECOND_PAGE: u16 = 80;
/// The most requests one read makes.
const REQUESTS: usize = 4;
/// The longest wait before a room whose reads keep failing is tried again.
const LONGEST_WAIT: Duration = Duration::from_secs(5 * 60);
/// How long after the user last wrote or sent the reads wait.
const AFTER_USER: Duration = Duration::from_secs(5);
/// How long the reads give way to what the user does at most in one go.
const YIELD_MAX: Duration = Duration::from_secs(20);
/// How often a pause with no end known is looked at again.
const LOOK_AGAIN: Duration = Duration::from_secs(2);

/// The times the reads keep to: `SPACING` and `PATIENCE`, shorter in tests.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Limits {
    pub spacing: Duration,
    pub patience: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            spacing: SPACING,
            patience: PATIENCE,
        }
    }
}

/// Which room is read next, and when.
#[derive(Debug, Default)]
pub(crate) struct Schedule {
    limits: Limits,
    /// Rooms to look at, with the time of their latest activity and how many
    /// syncs left something out since their last read.
    pending: HashMap<OwnedRoomId, (u64, u32)>,
    /// When each room was last asked about, and how many reads of it failed
    /// in a row since.
    last: HashMap<OwnedRoomId, (Instant, u32)>,
    /// The rooms read now, with what `last` held before.
    running: HashMap<OwnedRoomId, Option<(Instant, u32)>>,
}

/// How a read ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Read {
    /// Nothing to read: no request was made.
    Nothing,
    /// Read.
    Done,
    /// Failed or given up: tried again later.
    Failed,
}

impl Schedule {
    pub(crate) fn new(limits: Limits) -> Self {
        Self {
            limits,
            ..Self::default()
        }
    }

    /// `syncs` syncs left something out of `room_id`, last active at
    /// `activity`; none to look whether one did.
    pub(crate) fn mark(&mut self, room_id: OwnedRoomId, activity: u64, syncs: u32) {
        let (at, gaps) = self.pending.entry(room_id).or_default();
        *at = (*at).max(activity);
        *gaps = gaps.saturating_add(syncs);
    }

    /// The room is left: nothing of it is read.
    pub(crate) fn forget(&mut self, room_id: &OwnedRoomId) {
        self.pending.remove(room_id);
        self.last.remove(room_id);
    }

    /// The pre-fetch was switched off: what was waiting is not read later.
    pub(crate) fn clear(&mut self) {
        self.pending.clear();
    }

    fn wait_of(&self, room_id: &OwnedRoomId) -> Duration {
        match self.last.get(room_id) {
            None => Duration::ZERO,
            Some((_, failures)) => {
                let spacing = self.limits.spacing;
                spacing
                    .saturating_mul(1 << failures.saturating_sub(1).min(8))
                    .min(LONGEST_WAIT.max(spacing))
            }
        }
    }

    fn due_at(&self, room_id: &OwnedRoomId) -> Option<Instant> {
        self.last
            .get(room_id)
            .map(|(at, _)| *at + self.wait_of(room_id))
    }

    /// The room to read now, if one may be: the most recently active of those
    /// whose last read is `SPACING` ago, while fewer than `AT_ONCE` run.
    /// With the room, how many gaps syncs left in it at most (one when not
    /// known).
    pub(crate) fn next(&mut self, now: Instant) -> Option<(OwnedRoomId, u32)> {
        if self.running.len() >= AT_ONCE {
            return None;
        }
        let room_id = self
            .pending
            .iter()
            .filter(|(room_id, _)| !self.running.contains_key(*room_id))
            .filter(|(room_id, _)| self.due_at(room_id).is_none_or(|at| at <= now))
            .max_by(|a, b| a.1.0.cmp(&b.1.0).then_with(|| b.0.cmp(a.0)))
            .map(|(room_id, _)| room_id.clone())?;
        let (_, gaps) = self.pending.remove(&room_id).unwrap_or_default();
        let failures = self.last.get(&room_id).map_or(0, |(_, failures)| *failures);
        let before = self.last.insert(room_id.clone(), (now, failures));
        self.running.insert(room_id.clone(), before);
        Some((room_id, gaps.max(1)))
    }

    /// The read of `room_id` ended as `read`. A look that asked nothing
    /// does not count as a read; a failed one is read again later, later
    /// each time it fails again.
    pub(crate) fn done(&mut self, room_id: &OwnedRoomId, read: Read, activity: u64, gaps: u32) {
        let Some(before) = self.running.remove(room_id) else {
            return;
        };
        match read {
            Read::Nothing => match before {
                Some(before) => {
                    self.last.insert(room_id.clone(), before);
                }
                None => {
                    self.last.remove(room_id);
                }
            },
            Read::Done => {
                if let Some((_, failures)) = self.last.get_mut(room_id) {
                    *failures = 0;
                }
            }
            Read::Failed => {
                if let Some((_, failures)) = self.last.get_mut(room_id) {
                    *failures = failures.saturating_add(1);
                }
                self.mark(room_id.clone(), activity, gaps);
            }
        }
    }

    /// How long until a room waiting is due: `None` if none waits, or while
    /// `AT_ONCE` run (one ending wakes the caller).
    pub(crate) fn due_in(&self, now: Instant) -> Option<Duration> {
        if self.running.len() >= AT_ONCE {
            return None;
        }
        self.pending
            .keys()
            .filter(|room_id| !self.running.contains_key(*room_id))
            .map(|room_id| {
                self.due_at(room_id)
                    .map_or(Duration::ZERO, |at| at.saturating_duration_since(now))
            })
            .min()
    }

    #[cfg(test)]
    fn running(&self) -> usize {
        self.running.len()
    }
}

/// What the reads depend on, apart from the client.
pub(crate) trait Conditions: Send + Sync + 'static {
    /// Whether the pre-fetch is on.
    fn enabled(&self) -> bool;
    /// How long no read may start; `None` while one may.
    fn pause(&self) -> Option<Duration>;
    /// Whether the pre-fetch covers `room`, and nothing else reads what was
    /// left out of it.
    fn covers<'a>(&'a self, room: &'a Room) -> BoxFuture<'a, bool>;
    /// What was sent before this is not new to the pre-fetch.
    fn since(&self) -> Option<u64>;
    /// What a read learned of the homeserver.
    fn record(&self, outcome: Outcome);
}

/// The latest activity of `room`, to read the most recently active first.
fn activity_of(room: Option<&Room>) -> u64 {
    room.and_then(|room| room.latest_event_timestamp())
        .map_or(0, |ts| u64::from(ts.get()))
}

/// Every room an account is in, to be looked at: after a start or a
/// reconnection, or when what syncs brought was missed.
fn sweep(client: &Client, schedule: &mut Schedule) {
    for room in client.rooms() {
        if room.state() == RoomState::Joined && !room.is_space() {
            schedule.mark(room.room_id().to_owned(), activity_of(Some(&room)), 0);
        }
    }
}

/// Reads what a sync left out of the rooms the pre-fetch covers for as long as
/// the account runs. `sweeps` asks for every room to be looked at.
pub(crate) async fn run(
    client: Client,
    conditions: Arc<dyn Conditions>,
    mut updates: tokio::sync::broadcast::Receiver<Arc<matrix_sdk::sync::RoomUpdates>>,
    mut sweeps: mpsc::UnboundedReceiver<()>,
    limits: Limits,
) {
    let mut schedule = Schedule::new(limits);
    #[allow(clippy::type_complexity)]
    let mut running: FuturesUnordered<
        BoxFuture<'static, (OwnedRoomId, Read, Option<Outcome>, u32)>,
    > = FuturesUnordered::new();
    loop {
        let enabled = conditions.enabled();
        if !enabled {
            schedule.clear();
        }
        let pause = conditions.pause();
        if pause.is_none() {
            while let Some((room_id, gaps)) = schedule.next(Instant::now()) {
                let room = client.get_room(&room_id);
                let covered = match &room {
                    Some(room) => conditions.covers(room).await,
                    None => false,
                };
                let Some(room) = room.filter(|_| covered) else {
                    tracing::debug!(room = %room_id, "what a sync left out is not read here");
                    schedule.done(&room_id, Read::Nothing, 0, 0);
                    continue;
                };
                let since = conditions
                    .since()
                    .and_then(|ms| UInt::new(ms).map(MilliSecondsSinceUnixEpoch));
                tracing::debug!(room = %room_id, gaps, "reading what syncs left out");
                let read = read(room, since, gaps);
                running.push(Box::pin(async move {
                    match tokio::time::timeout(limits.patience, in_own_task(read)).await {
                        Ok((read, outcome)) => (room_id, read, outcome, gaps),
                        // Given up: the request stops with its task, and the
                        // room is read again later. One room's trouble says
                        // nothing of the homeserver's load.
                        Err(_) => {
                            tracing::debug!(room = %room_id, "reading what a sync left out took too long");
                            (room_id, Read::Failed, None, gaps)
                        }
                    }
                }));
            }
        }
        let timer = match pause {
            Some(wait) => wait.min(LOOK_AGAIN),
            None => schedule
                .due_in(Instant::now())
                .unwrap_or(Duration::from_secs(3600)),
        };
        tokio::select! {
            update = updates.recv() => match update {
                Ok(update) => {
                    if !enabled {
                        continue;
                    }
                    for room_id in update.left.keys() {
                        schedule.forget(room_id);
                    }
                    for (room_id, update) in &update.joined {
                        if !update.skipped_events() {
                            continue;
                        }
                        let newest = update
                            .timeline
                            .events
                            .iter()
                            .filter_map(|event| event.timestamp_raw())
                            .map(|ts| u64::from(ts.get()))
                            .max();
                        let activity = newest
                            .unwrap_or_else(|| activity_of(client.get_room(room_id).as_ref()));
                        tracing::debug!(room = %room_id, "a sync left something out");
                        schedule.mark(room_id.clone(), activity, 1);
                    }
                }
                Err(RecvError::Lagged(_)) => if enabled { sweep(&client, &mut schedule) },
                Err(RecvError::Closed) => return,
            },
            swept = sweeps.recv() => match swept {
                Some(()) => if enabled { sweep(&client, &mut schedule) },
                None => return,
            },
            Some((room_id, read, outcome, gaps)) = running.next(), if !running.is_empty() => {
                if let Some(outcome) = outcome {
                    conditions.record(outcome);
                }
                tracing::debug!(room = %room_id, ?read, "read what syncs left out");
                let activity = activity_of(client.get_room(&room_id).as_ref());
                schedule.done(&room_id, read, activity, gaps);
            }
            () = tokio::time::sleep(timer) => {}
        }
    }
}

/// Reads what syncs left out of `room`, the newest gap first, back to
/// `BACK` messages from the newest: in one request or two for one gap, and
/// one more for each other gap that syncs within the spacing left, up to
/// `gaps` of them. A gap further back is not one a sync just left (a
/// back-pagination that reached known events leaves one): it waits for the
/// room to be scrolled.
async fn read(
    room: Room,
    since: Option<MilliSecondsSinceUnixEpoch>,
    mut gaps: u32,
) -> (Read, Option<Outcome>) {
    let Some((cache, _handles)) = crate::util::room_event_cache(&room).await else {
        return (Read::Nothing, None);
    };
    let mut read = Read::Nothing;
    let mut page = FIRST_PAGE;
    // The first gap is the one the last sync left; a narrower one in its
    // place, or one before it, only once a sync is known to have left it.
    let mut any = false;
    for _ in 0..REQUESTS {
        let filled = cache
            .pagination()
            .fill_left_out(page, BACK, since, any)
            .await
            .context("reading what a sync left out");
        tracing::debug!(room = %room.room_id(), page, any, filled = ?filled.as_ref().ok(), "a look at what a sync left out");
        match filled {
            // Not reached yet what was there before.
            Ok(Some(GapFill::Narrowed)) => page = SECOND_PAGE,
            // Another gap may be behind this one.
            Ok(Some(GapFill::Closed | GapFill::NoGap)) => {
                gaps = gaps.saturating_sub(1);
                if gaps == 0 {
                    return (Read::Done, None);
                }
                page = FIRST_PAGE;
            }
            Ok(None) => return (read, None),
            Err(error) => {
                tracing::debug!(room = %room.room_id(), %error.message, "could not read what a sync left out");
                return (Read::Failed, strain_of(&error));
            }
        }
        read = Read::Done;
        any = true;
    }
    (read, None)
}

/// What a failed read says of the homeserver's load.
fn strain_of(error: &dirac_protocol::BackendError) -> Option<Outcome> {
    match error.matrix.as_ref().map(|m| (m.status, m.retry_after_ms)) {
        Some((429, after)) => Some(Outcome::TooMany(
            after.map(|ms| Duration::from_millis(u64::from(ms))),
        )),
        Some((500..=599, _)) => Some(Outcome::Strained),
        Some(_) => None,
        None if error.code == dirac_protocol::ErrorCode::Network => Some(Outcome::Strained),
        None => None,
    }
}

/// The conditions of an account's pre-fetch.
struct OfAccount {
    /// Since when the reads have given way to what the user does.
    yielding: std::sync::Mutex<Option<Instant>>,
    active: Arc<Active>,
    service: Arc<Service>,
    homeserver: Arc<Homeserver>,
    account: String,
}

impl Conditions for OfAccount {
    fn enabled(&self) -> bool {
        self.service.settings().enabled
    }

    fn pause(&self) -> Option<Duration> {
        let active = &self.active;
        // Live while the sync runs and the homeserver has not refused it.
        let live = matches!(active.sync.state().get(), State::Running)
            && active.reach.get() == super::stall::Reach::Well;
        if !live || self.service.watch_hold().borrow().is_some() {
            return Some(LOOK_AGAIN);
        }
        if let Some(wait) = self.service.over_limit() {
            return Some(wait);
        }
        if let Some(wait) = self.homeserver.gate.lock().unwrap().wait(now_ms()) {
            return Some(wait);
        }
        // What the user does goes first, a room opening, a message written,
        // for `YIELD_MAX` at most: a user who keeps writing does not hold
        // the reads back for longer.
        let busy = !active.opening.lock().unwrap().is_empty()
            || now_ms().saturating_sub(*active.foreground.lock().unwrap())
                < u64::try_from(AFTER_USER.as_millis()).unwrap_or(u64::MAX);
        let mut yielding = self.yielding.lock().unwrap();
        if !busy {
            *yielding = None;
            return None;
        }
        let since = *yielding.get_or_insert_with(Instant::now);
        (since.elapsed() < YIELD_MAX).then_some(LOOK_AGAIN)
    }

    fn covers<'a>(&'a self, room: &'a Room) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let settings = self.service.settings();
            if !settings.enabled || room.is_space() {
                return false;
            }
            if super::prefetch::room_weight(room, &self.service, &self.account, &settings)
                .await
                .is_none()
            {
                return false;
            }
            let encrypted = room.encryption_state().is_encrypted();
            if self
                .active
                .search
                .reads_gaps_of(room.room_id().as_str(), encrypted)
            {
                return false;
            }
            // A built timeline fills its gaps itself (`warm_task`).
            self.active
                .timelines
                .live_of(room.room_id())
                .await
                .is_empty()
        })
    }

    fn since(&self) -> Option<u64> {
        self.service.enabled_since()
    }

    fn record(&self, outcome: Outcome) {
        self.service.record(&self.homeserver, outcome);
    }
}

/// Reads what syncs leave out for the pre-fetch of `active`, for as long as
/// the account runs. `updates` is subscribed to before the first sync.
pub(super) async fn gaps_task(
    active: Arc<Active>,
    service: Arc<Service>,
    updates: tokio::sync::broadcast::Receiver<Arc<matrix_sdk::sync::RoomUpdates>>,
) {
    let client = active.client.clone();
    let Some(account) = client.user_id().map(ToString::to_string) else {
        return;
    };
    let conditions = Arc::new(OfAccount {
        yielding: std::sync::Mutex::default(),
        homeserver: service.homeserver(client.homeserver().as_str()),
        active: active.clone(),
        service,
        account,
    });
    let (sweep, sweeps) = mpsc::unbounded_channel();
    // After a start, once the room list is there and the first syncs have
    // settled, and after each reconnection: every room is looked at, as the
    // syncs that told of their gaps may have come before this listened, or
    // been missed.
    let watcher = {
        let active = active.clone();
        async move {
            let mut loading = active.room_list.loading_state();
            while !matches!(
                loading.get(),
                matrix_sdk_ui::room_list_service::RoomListLoadingState::Loaded { .. }
            ) {
                if loading.next().await.is_none() {
                    return;
                }
            }
            super::ledger::syncs_settled(&active.client).await;
            if sweep.send(()).is_err() {
                return;
            }
            let mut state = active.sync.state();
            let mut was_running = matches!(state.get(), State::Running);
            while let Some(now) = state.next().await {
                let running = matches!(now, State::Running);
                if running && !was_running {
                    super::ledger::syncs_settled(&active.client).await;
                    if sweep.send(()).is_err() {
                        return;
                    }
                }
                was_running = running;
            }
        }
    };
    tokio::select! {
        () = run(client, conditions, updates, sweeps, Limits::default()) => {}
        () = watcher => std::future::pending().await,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    };

    use matrix_sdk::{
        config::SyncSettings,
        ruma::OwnedRoomId,
        test_utils::{
            mocks::MatrixMockServer,
            wiremock::{
                Mock, Request, Respond, ResponseTemplate,
                matchers::{method, path_regex, query_param},
            },
        },
    };
    use serde_json::{Value, json};

    use super::*;
    use crate::prefetch::gate::Gate;

    fn room(n: u8) -> OwnedRoomId {
        OwnedRoomId::try_from(format!("!r{n}:example.org")).unwrap()
    }

    #[test]
    fn the_first_read_goes_at_once_and_the_next_after_the_spacing() {
        let start = Instant::now();
        let mut schedule = Schedule::new(Limits::default());
        schedule.mark(room(1), 10, 1);
        assert_eq!(schedule.next(start), Some((room(1), 1)));
        // Left out again while it is read, and once more: one read, later,
        // of both gaps.
        schedule.mark(room(1), 11, 1);
        schedule.mark(room(1), 12, 1);
        assert_eq!(schedule.next(start), None);
        schedule.done(&room(1), Read::Done, 12, 1);
        assert_eq!(schedule.next(start + SPACING / 2), None);
        assert_eq!(schedule.due_in(start + SPACING / 2), Some(SPACING / 2));
        assert_eq!(schedule.next(start + SPACING), Some((room(1), 2)));
        schedule.done(&room(1), Read::Done, 12, 2);
        assert_eq!(schedule.due_in(start + SPACING), None, "nothing is waiting");
    }

    #[test]
    fn three_at_a_time_the_most_recently_active_first() {
        let now = Instant::now();
        let mut schedule = Schedule::new(Limits::default());
        for (n, activity) in [(1, 100), (2, 500), (3, 300), (4, 400), (5, 200)] {
            schedule.mark(room(n), activity, 1);
        }
        let first: Vec<_> = std::iter::from_fn(|| schedule.next(now).map(|(r, _)| r)).collect();
        assert_eq!(first, [room(2), room(4), room(3)]);
        assert_eq!(schedule.running(), AT_ONCE);
        assert_eq!(schedule.due_in(now), None, "the next waits for one to end");
        schedule.done(&room(4), Read::Done, 400, 1);
        assert_eq!(schedule.next(now), Some((room(5), 1)));
        assert_eq!(schedule.next(now), None);
        schedule.done(&room(2), Read::Nothing, 500, 1);
        assert_eq!(schedule.next(now), Some((room(1), 1)));
    }

    #[test]
    fn a_look_that_asked_nothing_is_not_a_read_and_a_failed_one_is_tried_again_later() {
        let now = Instant::now();
        let mut schedule = Schedule::new(Limits::default());
        // A look after a start, at a room with no gap: a sync that leaves
        // something out of it right after is read at once.
        schedule.mark(room(1), 1, 0);
        assert_eq!(schedule.next(now), Some((room(1), 1)));
        schedule.done(&room(1), Read::Nothing, 1, 1);
        schedule.mark(room(1), 2, 1);
        assert_eq!(schedule.next(now), Some((room(1), 1)));
        // Failed: not dropped, read again after the spacing, then after
        // twice that, and so on.
        schedule.done(&room(1), Read::Failed, 2, 1);
        assert_eq!(schedule.next(now + SPACING / 2), None);
        assert_eq!(schedule.next(now + SPACING), Some((room(1), 1)));
        schedule.done(&room(1), Read::Failed, 2, 1);
        let then = now + SPACING;
        assert_eq!(schedule.next(then + SPACING), None);
        assert_eq!(schedule.next(then + SPACING * 2), Some((room(1), 1)));
        schedule.done(&room(1), Read::Done, 2, 1);
        // Done: back to the spacing.
        schedule.mark(room(1), 3, 1);
        let then = then + SPACING * 2;
        assert_eq!(schedule.next(then + SPACING), Some((room(1), 1)));
        // Left, and switched off: nothing waits.
        schedule.done(&room(1), Read::Failed, 3, 1);
        schedule.forget(&room(1));
        assert_eq!(schedule.next(then + SPACING * 100), None);
        schedule.mark(room(2), 1, 1);
        schedule.clear();
        assert_eq!(schedule.next(then + SPACING * 100), None);
    }

    /// The conditions of a test: on, nothing excluded, the homeserver's gate.
    #[derive(Default)]
    struct Fake {
        off: AtomicBool,
        held: AtomicBool,
        excluded: Mutex<Vec<OwnedRoomId>>,
        gate: Mutex<Gate>,
        recorded: Mutex<Vec<Outcome>>,
        /// When the first outcome was recorded.
        first_recorded: Mutex<Option<Instant>>,
        /// When the pre-fetch was switched on, as the service keeps it.
        since: Mutex<Option<u64>>,
    }

    impl Conditions for Fake {
        fn enabled(&self) -> bool {
            !self.off.load(Ordering::SeqCst)
        }

        fn pause(&self) -> Option<Duration> {
            if self.held.load(Ordering::SeqCst) {
                return Some(Duration::from_millis(100));
            }
            self.gate.lock().unwrap().wait(now_ms())
        }

        fn covers<'a>(&'a self, room: &'a Room) -> BoxFuture<'a, bool> {
            let covered = !self
                .excluded
                .lock()
                .unwrap()
                .iter()
                .any(|r| r == room.room_id());
            Box::pin(std::future::ready(covered))
        }

        fn since(&self) -> Option<u64> {
            *self.since.lock().unwrap()
        }

        fn record(&self, outcome: Outcome) {
            self.gate.lock().unwrap().record(outcome, now_ms());
            self.first_recorded
                .lock()
                .unwrap()
                .get_or_insert_with(Instant::now);
            self.recorded.lock().unwrap().push(outcome);
        }
    }

    fn message(event_id: &str, ts: u64) -> Value {
        json!({
            "type": "m.room.message", "sender": "@friend:example.org",
            "event_id": event_id, "origin_server_ts": ts,
            "content": { "msgtype": "m.text", "body": event_id },
        })
    }

    /// The requests for pages of history, with the room and when each came.
    #[derive(Clone, Default)]
    struct Asked(Arc<Mutex<Vec<(String, Instant)>>>);

    impl Asked {
        fn of(&self, n: u8) -> usize {
            let room = room(n).to_string();
            self.0
                .lock()
                .unwrap()
                .iter()
                .filter(|(r, _)| *r == room)
                .count()
        }

        fn times_of(&self, n: u8) -> Vec<Instant> {
            let room = room(n).to_string();
            self.0
                .lock()
                .unwrap()
                .iter()
                .filter(|(r, _)| *r == room)
                .map(|(_, at)| *at)
                .collect()
        }

        fn all(&self) -> usize {
            self.0.lock().unwrap().len()
        }

        /// The most that were under way together, each `held` long.
        fn most_at_once(&self, held: Duration) -> usize {
            let times: Vec<Instant> = self.0.lock().unwrap().iter().map(|(_, at)| *at).collect();
            times
                .iter()
                .map(|start| {
                    times
                        .iter()
                        .filter(|at| **at >= *start && **at < *start + held)
                        .count()
                })
                .max()
                .unwrap_or(0)
        }
    }

    /// Answers a room's page with what was left out and the event before,
    /// after `delay`, or as `answer` says.
    struct Page {
        asked: Asked,
        room: OwnedRoomId,
        answer: ResponseTemplate,
    }

    impl Respond for Page {
        fn respond(&self, _: &Request) -> ResponseTemplate {
            self.asked
                .0
                .lock()
                .unwrap()
                .push((self.room.to_string(), Instant::now()));
            self.answer.clone()
        }
    }

    struct Rig {
        server: MatrixMockServer,
        client: Client,
        fake: Arc<Fake>,
        asked: Asked,
        batch: Mutex<u32>,
        sweep: mpsc::UnboundedSender<()>,
        _run: matrix_sdk::executor::AbortOnDrop<()>,
    }

    /// The left-out messages of room `n`, newest first, with the event before.
    fn left_out_page(n: u8) -> Value {
        json!({
            "start": "s", "end": format!("older {n}"),
            "chunk": [
                message(&format!("$r{n}-2"), 2_000),
                message(&format!("$r{n}-1"), 1_500),
                message(&format!("$r{n}-0"), 1_000),
            ],
        })
    }

    impl Rig {
        async fn new(limits: Limits) -> Self {
            let server = MatrixMockServer::new().await;
            let client = server
                .client_builder()
                .on_builder(|builder| {
                    builder.with_threading_support(matrix_sdk::ThreadingSupport::Enabled {
                        with_subscriptions: false,
                    })
                })
                .build()
                .await;
            let fake = Arc::new(Fake::default());
            let (sweep, sweeps) = mpsc::unbounded_channel();
            let run = matrix_sdk::executor::AbortOnDrop::new(matrix_sdk::executor::spawn(run(
                client.clone(),
                fake.clone(),
                client.subscribe_to_all_room_updates_shared(),
                sweeps,
                limits,
            )));
            // Any other page of history is counted too.
            let asked = Asked::default();
            Mock::given(method("GET"))
                .and(path_regex("/messages"))
                .respond_with(Page {
                    asked: asked.clone(),
                    room: OwnedRoomId::try_from("!unexpected:example.org").unwrap(),
                    answer: ResponseTemplate::new(404).set_body_json(json!({
                        "errcode": "M_NOT_FOUND", "error": "no such page",
                    })),
                })
                .with_priority(10)
                .mount(server.server())
                .await;
            Self {
                server,
                client,
                fake,
                asked,
                batch: Mutex::new(0),
                sweep,
                _run: run,
            }
        }

        async fn sync(&self, rooms: Value) {
            let batch = {
                let mut batch = self.batch.lock().unwrap();
                *batch += 1;
                *batch
            };
            self.server
                .mock_sync()
                .ok_json(json!({ "next_batch": format!("b{batch}"), "rooms": { "join": rooms } }))
                .mock_once()
                .mount()
                .await;
            self.client
                .sync_once(SyncSettings::default())
                .await
                .unwrap();
        }

        /// Rooms with one message each, and how their page of history is
        /// answered.
        async fn rooms(&self, rooms: &[(u8, ResponseTemplate)]) {
            let mut join = serde_json::Map::new();
            for (n, answer) in rooms {
                join.insert(
                    room(*n).to_string(),
                    json!({ "timeline": { "events": [message(&format!("$r{n}-0"), 1_000)] } }),
                );
                Mock::given(method("GET"))
                    .and(path_regex(format!("/rooms/{}/messages", room(*n))))
                    .and(query_param("from", format!("gap {n}")))
                    .respond_with(Page {
                        asked: self.asked.clone(),
                        room: room(*n),
                        answer: answer.clone(),
                    })
                    .mount(self.server.server())
                    .await;
            }
            self.sync(Value::Object(join)).await;
        }

        /// A sync that brings only the newest of three messages of each room.
        async fn leave_out(&self, rooms: &[u8]) {
            self.leave_out_at(rooms, 3_000).await;
        }

        /// The same, the newest sent at `ts`.
        async fn leave_out_at(&self, rooms: &[u8], ts: u64) {
            let mut join = serde_json::Map::new();
            for n in rooms {
                join.insert(
                    room(*n).to_string(),
                    json!({ "timeline": {
                        "events": [message(&format!("$r{n}-3"), ts)],
                        "limited": true, "prev_batch": format!("gap {n}"),
                    } }),
                );
            }
            self.sync(Value::Object(join)).await;
        }

        async fn held(&self, n: u8) -> Vec<String> {
            let (cache, _handles) = self
                .client
                .event_cache()
                .unwrap()
                .room(&room(n))
                .await
                .unwrap();
            cache
                .events()
                .await
                .unwrap()
                .iter()
                .filter_map(|event| event.event_id().map(ToString::to_string))
                .collect()
        }
    }

    fn answered(n: u8, delay: Duration) -> ResponseTemplate {
        ResponseTemplate::new(200)
            .set_body_json(left_out_page(n))
            .set_delay(delay)
    }

    async fn until(what: &str, within: Duration, mut holds: impl FnMut() -> bool) {
        let end = Instant::now() + within;
        while !holds() {
            assert!(Instant::now() < end, "not in time: {what}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    fn short() -> Limits {
        Limits {
            spacing: Duration::from_millis(400),
            patience: Duration::from_millis(250),
        }
    }

    /// What a sync left out of several rooms is read at once, three at a
    /// time, once per room: the gap closes in place. More left out within the
    /// spacing is read once, after it.
    ///
    /// When each read goes, and how many at once, the schedule's own tests
    /// show (`the_first_read_goes_at_once_and_the_next_after_the_spacing`,
    /// `three_at_a_time_the_most_recently_active_first`); here, what is read
    /// and how often, against a homeserver, with bounds that hold however
    /// busy the machine is. No read is given up meanwhile: what one given up
    /// does is not this test's.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn left_out_messages_are_read_at_once_three_at_a_time_and_once_per_room() {
        let limits = Limits {
            patience: Duration::from_secs(60),
            ..short()
        };
        let rig = Rig::new(limits).await;
        let hold = Duration::from_millis(120);
        let rooms: Vec<_> = (1..=5).map(|n| (n, answered(n, hold))).collect();
        rig.rooms(&rooms).await;
        let started = Instant::now();
        rig.leave_out(&[1, 2, 3, 4, 5]).await;
        until("every room read", Duration::from_secs(30), || {
            rig.asked.all() == 5
        })
        .await;
        // Never more than three: a read begins only once one before it was
        // answered, and the homeserver answers each `hold` after it came.
        assert!(rig.asked.most_at_once(hold) <= AT_ONCE);
        for n in 1..=5 {
            assert_eq!(rig.asked.of(n), 1);
        }
        let end = Instant::now() + Duration::from_secs(30);
        while rig.held(1).await.len() < 3 {
            assert!(Instant::now() < end, "the gap did not close");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(rig.held(1).await.ends_with(&[
            "$r1-1".to_owned(),
            "$r1-2".to_owned(),
            "$r1-3".to_owned()
        ]));
        let first = rig.asked.times_of(1)[0];

        // Two syncs right after leave out more: read once, after the
        // spacing, both gaps, the newest first.
        let pages = [
            (
                "again 4",
                json!([message("$r1-3", 3_000), message("$r1-2", 2_000)]),
            ),
            (
                "again 6",
                json!([
                    message("$r1-5", 5_000),
                    message("$r1-4", 4_000),
                    message("$r1-3", 3_000)
                ]),
            ),
        ];
        for (from, chunk) in pages {
            Mock::given(method("GET"))
                .and(path_regex(format!("/rooms/{}/messages", room(1))))
                .and(query_param("from", from))
                .respond_with(Page {
                    asked: rig.asked.clone(),
                    room: room(1),
                    answer: ResponseTemplate::new(200)
                        .set_body_json(json!({ "start": "s", "end": "e", "chunk": chunk })),
                })
                .mount(rig.server.server())
                .await;
        }
        for (k, ts) in [(4, 4_000), (6, 6_000)] {
            rig.sync(json!({ room(1).to_string(): { "timeline": {
                "events": [message(&format!("$r1-{k}"), ts)],
                "limited": true, "prev_batch": format!("again {k}"),
            } } }))
            .await;
        }
        let end = Instant::now() + Duration::from_secs(30);
        while rig.asked.of(1) < 3 {
            if Instant::now() >= end {
                let asked: Vec<String> = rig
                    .server
                    .server()
                    .received_requests()
                    .await
                    .unwrap_or_default()
                    .iter()
                    .filter(|r| r.url.path().contains("/messages"))
                    .map(|r| r.url.query().unwrap_or_default().to_owned())
                    .collect();
                panic!(
                    "not read again: {:?} asked {asked:?} held {:?}",
                    rig.asked
                        .times_of(1)
                        .iter()
                        .map(|at| *at - started)
                        .collect::<Vec<_>>(),
                    rig.held(1).await,
                );
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let times = rig.asked.times_of(1);
        // The spacing runs from when the first read began, after the sync
        // that left the messages out.
        assert!(
            times[1] - started >= short().spacing,
            "{:?}",
            times[1] - started
        );
        assert!(times[1] > first);
        let end = Instant::now() + Duration::from_secs(30);
        while !rig.held(1).await.contains(&"$r1-5".to_owned()) {
            assert!(Instant::now() < end, "the newest gap did not close");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        tokio::time::sleep(short().spacing + Duration::from_millis(150)).await;
        assert_eq!(rig.asked.of(1), 3, "nothing more");
        assert_eq!(rig.asked.all(), 7);
    }

    /// Nothing is asked while the pre-fetch is off, for a room it does not
    /// cover, nor for a gap something else filled.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn nothing_is_asked_when_off_for_rooms_left_alone_or_gaps_filled() {
        let rig = Rig::new(short()).await;
        let rooms: Vec<_> = (1..=3).map(|n| (n, answered(n, Duration::ZERO))).collect();
        rig.rooms(&rooms).await;

        // What was left out while off is not new when switched on again, also
        // to a look at every room.
        rig.fake.off.store(true, Ordering::SeqCst);
        rig.leave_out_at(&[1], 3_000).await;
        tokio::time::sleep(Duration::from_millis(120)).await;
        *rig.fake.since.lock().unwrap() = Some(4_000);
        rig.fake.off.store(false, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(rig.asked.all(), 0, "off");

        rig.fake.excluded.lock().unwrap().push(room(2));
        rig.leave_out_at(&[2], 5_000).await;
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(rig.asked.all(), 0, "left alone");

        // Filled by the room opening while the reads waited.
        rig.fake.held.store(true, Ordering::SeqCst);
        rig.leave_out_at(&[3], 5_000).await;
        let (cache, _handles) = rig
            .client
            .event_cache()
            .unwrap()
            .room(&room(3))
            .await
            .unwrap();
        cache.pagination().run_backwards_once(20).await.unwrap();
        assert_eq!(rig.asked.of(3), 1);
        rig.fake.held.store(false, Ordering::SeqCst);
        // A look at every room, as after a start.
        rig.sweep.send(()).unwrap();
        tokio::time::sleep(Duration::from_millis(180)).await;
        assert_eq!(rig.asked.of(3), 1, "filled already");
        assert_eq!(rig.asked.all(), 1, "{:?}", rig.asked.0.lock().unwrap());
    }

    /// A homeserver that does not answer for one room holds up no other; the
    /// room is given up and read again later. One that asks to wait is given
    /// the time, by every read.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_room_that_hangs_holds_up_no_other_and_a_wait_asked_for_is_kept() {
        let rig = Rig::new(short()).await;
        // Refused once: a second refusal would hold room 5 again, for as long
        // as room 4 is asked about first.
        Mock::given(method("GET"))
            .and(path_regex(format!("/rooms/{}/messages", room(4))))
            .respond_with(Page {
                asked: rig.asked.clone(),
                room: room(4),
                answer: ResponseTemplate::new(429).set_body_json(json!({
                    "errcode": "M_LIMIT_EXCEEDED", "error": "slow down", "retry_after_ms": 600,
                })),
            })
            .up_to_n_times(1)
            .with_priority(1)
            .mount(rig.server.server())
            .await;
        rig.rooms(&[
            (1, answered(1, Duration::from_secs(30))),
            (2, answered(2, Duration::ZERO)),
            (3, answered(3, Duration::ZERO)),
            (4, answered(4, Duration::ZERO)),
            (5, answered(5, Duration::ZERO)),
        ])
        .await;
        rig.leave_out(&[1, 2, 3]).await;
        until("the others read", Duration::from_secs(1), || {
            rig.asked.of(2) == 1 && rig.asked.of(3) == 1
        })
        .await;
        // Asked is not yet kept: the answer is written a moment later.
        let late = tokio::time::Instant::now() + Duration::from_secs(5);
        while rig.held(2).await.len() != 3 {
            assert!(
                tokio::time::Instant::now() < late,
                "answered while the other hangs"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // Given up after its patience, tried again after the spacing.
        until("tried again", Duration::from_secs(4), || {
            rig.asked.of(1) >= 2
        })
        .await;

        rig.leave_out(&[4]).await;
        until("asked to wait", Duration::from_secs(1), || {
            !rig.fake.recorded.lock().unwrap().is_empty()
        })
        .await;
        assert_eq!(
            rig.fake.recorded.lock().unwrap()[0],
            Outcome::TooMany(Some(Duration::from_millis(600)))
        );
        // From when the wait was asked for: the test's own syncs wait for it
        // too (the homeserver's gate), so that noticing it comes later.
        let told = rig.fake.first_recorded.lock().unwrap().unwrap();
        rig.leave_out(&[5]).await;
        until("read after the wait", Duration::from_secs(3), || {
            rig.asked.of(5) == 1
        })
        .await;
        assert!(
            told.elapsed() >= Duration::from_millis(450),
            "{:?}",
            told.elapsed()
        );
        // The room asked about is read again too, also only after the wait.
        until("asked again after the wait", Duration::from_secs(3), || {
            rig.asked.of(4) == 2
        })
        .await;
        let times = rig.asked.times_of(4);
        assert!(
            times[1] - times[0] >= Duration::from_millis(450),
            "{:?}",
            times[1] - times[0]
        );
    }
}
