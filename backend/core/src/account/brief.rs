//! When an account syncs: while the app is in front of the user, and
//! briefly in the background after pushes.
//!
//! A push fetches the event it names on its own, for its notification, and
//! keeps nothing of it. So that the app opens on what the pushes told of,
//! the host has the account's normal sync run for a moment once they are
//! handled (`Backend::sync_briefly_within`; Android's push worker does):
//! from the position it stopped at, into the stores the app opens from.
//!
//! - It ends as soon as what the pushes named is stored (a message that came
//!   without its key gives the key [`KEYS_WITHIN`]), and at once when a
//!   newer push comes (which must be told first, and needs the encryption
//!   sync's turn at the keys), when the homeserver cannot be reached or
//!   refuses, or when its time is over. Nothing is tried again: the next
//!   push or the app's return is the next try.
//! - The app coming to the front during it just goes on with it.
//! - A completed one is followed by no other for [`BETWEEN`].
//! - It never asks without a position (`RoomListService::may_start_over`):
//!   the homeserver would put everything together from the start, and go on
//!   with that after the sync ended. The encryption sync may: that costs
//!   little.
//! - It tells the user nothing ([`Active::syncs_in_front`]): what is news is
//!   for the pushes to say, each by its own event. What was read elsewhere
//!   is still taken down. Nor does it do what an open app does with a sync:
//!   ready rooms, restore backups, or ask why the homeserver is away.

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use matrix_sdk::ruma::{OwnedEventId, OwnedRoomId, time::Instant};
use matrix_sdk_ui::sync_service::State as SyncState;
use tokio::sync::watch;

use super::Active;

/// How long after a completed brief sync no other runs.
#[cfg(not(target_family = "wasm"))]
const BETWEEN: Duration = Duration::from_secs(60);

/// The rooms a brief sync brings whole, those with the latest activity: as
/// many as the first part of the room list has.
#[cfg(not(target_family = "wasm"))]
const ROOMS: usize = 20;

/// How often a brief sync looks at how its requests fare: the SDK tells of
/// an answer, not of a request that failed.
#[cfg(not(target_family = "wasm"))]
const LOOK_EVERY: Duration = Duration::from_millis(100);

/// A brief sync whose request has not gone out after this long is held back:
/// the homeserver asked to be left alone, or may still be at work on an
/// earlier request.
#[cfg(not(target_family = "wasm"))]
const HELD_BACK: Duration = Duration::from_secs(3);

/// How long the key of a message that came without one is waited for, once
/// the messages are there. A homeserver that has it says so at once; one with
/// nothing to say may hold the request open (Continuwuity does).
#[cfg(not(target_family = "wasm"))]
const KEYS_WITHIN: Duration = Duration::from_secs(3);

/// Set in the state store while the room list's sync has no position, which
/// a process started for the next push could not tell otherwise.
const LOST_POSITION: &[u8] = b"dirac.briefSync.lostPosition";

/// The most events of pushes a brief sync looks for.
const NAMED_KEPT: usize = 50;

/// What the account's sync is to do.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Doing {
    Stopped,
    /// It runs for a moment, in the background.
    Brief,
    /// It runs for as long as the app is in front.
    Front,
}

#[derive(Clone, Copy, Debug)]
struct State {
    /// Whether a brief sync is asked for.
    wanted: bool,
    /// The pushes under way that fetch something: no brief sync runs beside
    /// them.
    pushes: usize,
    /// How many of them began so far.
    #[cfg_attr(target_family = "wasm", allow(dead_code))]
    pushed: u64,
    /// How often every brief sync was told to end.
    #[cfg_attr(target_family = "wasm", allow(dead_code))]
    ends: u64,
    /// `Brief` and `Front` from before the sync starts, `Stopped` once it
    /// has stopped.
    doing: Doing,
}

/// The brief syncs of an account, and what its sync does.
pub(crate) struct Briefly {
    state: watch::Sender<State>,
    /// Held by the brief sync under way: one at a time.
    #[cfg(not(target_family = "wasm"))]
    turn: tokio::sync::Mutex<()>,
    /// When the last one completed, by the clock that stops while the device
    /// sleeps and by the wall clock (milliseconds since the epoch).
    #[cfg(not(target_family = "wasm"))]
    completed: Mutex<Option<(Instant, u64)>>,
    /// What pushes named in the background and no brief sync found stored
    /// yet, the oldest first.
    named: Mutex<Vec<(OwnedRoomId, OwnedEventId)>>,
}

impl Briefly {
    /// For an account whose sync starts with it unless the app is in the
    /// `background`.
    pub(super) fn new(background: bool) -> Self {
        let doing = if background {
            Doing::Stopped
        } else {
            Doing::Front
        };
        Self {
            state: watch::Sender::new(State {
                wanted: false,
                pushes: 0,
                pushed: 0,
                ends: 0,
                doing,
            }),
            #[cfg(not(target_family = "wasm"))]
            turn: Default::default(),
            #[cfg(not(target_family = "wasm"))]
            completed: Default::default(),
            named: Default::default(),
        }
    }

    /// A push that fetches something is under way for as long as what this
    /// gives is held: a brief sync ends for it, and none starts.
    pub(super) fn push(self: &Arc<Self>) -> PushUnderWay {
        self.state.send_modify(|state| {
            state.pushes += 1;
            state.pushed += 1;
        });
        PushUnderWay(self.clone())
    }

    /// Waits until no brief sync runs any more, for `patience` at most. One
    /// ends at once for a push ([`Self::push`]); the wait is for an answer
    /// it was taking in.
    pub(super) async fn out_of_the_way(&self, patience: Duration) {
        let mut state = self.state.subscribe();
        let ended = state.wait_for(|state| state.doing != Doing::Brief);
        let _ = matrix_sdk::timeout::timeout(ended, patience).await;
    }

    /// A push named an event: the next brief sync goes on until it is
    /// stored.
    pub(super) fn named(&self, room_id: OwnedRoomId, event_id: OwnedEventId) {
        let mut named = self.named.lock().unwrap();
        if named.iter().any(|(_, known)| *known == event_id) {
            return;
        }
        if named.len() >= NAMED_KEPT {
            named.remove(0);
        }
        named.push((room_id, event_id));
    }

    /// Ends the brief sync under way, if any.
    #[cfg(not(target_family = "wasm"))]
    pub(super) fn end(&self) {
        self.state.send_modify(|state| state.ends += 1);
    }

    /// Whether one runs now.
    #[cfg(all(test, not(target_family = "wasm")))]
    pub(super) fn runs(&self) -> bool {
        self.state.borrow().doing == Doing::Brief
    }

    /// Whether the last completed one is less than [`BETWEEN`] ago. By both
    /// clocks: on Android the first stops while the device sleeps, and the
    /// second can be set back.
    #[cfg(not(target_family = "wasm"))]
    fn recently(&self) -> bool {
        completed_recently(
            *self.completed.lock().unwrap(),
            Instant::now(),
            crate::util::now_ms(),
        )
    }
}

#[cfg(not(target_family = "wasm"))]
fn completed_recently(completed: Option<(Instant, u64)>, now: Instant, now_ms: u64) -> bool {
    completed.is_some_and(|(at, at_ms)| {
        now.saturating_duration_since(at) < BETWEEN
            && u128::from(now_ms.saturating_sub(at_ms)) < BETWEEN.as_millis()
    })
}

/// See [`Briefly::push`].
pub(super) struct PushUnderWay(Arc<Briefly>);

impl Drop for PushUnderWay {
    fn drop(&mut self) {
        self.0.state.send_modify(|state| state.pushes -= 1);
    }
}

/// A brief sync is asked for while this is held.
#[cfg(not(target_family = "wasm"))]
struct Wanted<'a> {
    briefly: &'a Briefly,
    /// `State::pushed` when it was asked for: a push since cut it short,
    /// also one that is done by the time anybody looks.
    pushed: u64,
}

#[cfg(not(target_family = "wasm"))]
impl<'a> Wanted<'a> {
    /// None when a push came first.
    fn ask(briefly: &'a Briefly) -> Option<Self> {
        let mut pushed = 0;
        briefly
            .state
            .send_if_modified(|state| {
                pushed = state.pushed;
                state.wanted = state.pushes == 0;
                state.wanted
            })
            .then(|| Self { briefly, pushed })
    }
}

#[cfg(not(target_family = "wasm"))]
impl Drop for Wanted<'_> {
    fn drop(&mut self) {
        self.briefly.state.send_modify(|state| state.wanted = false);
    }
}

/// Starts and stops the account's sync: it runs while the app is in front,
/// and while a brief sync is asked for. Runs for as long as the account is
/// logged in.
pub(super) async fn follow(active: Arc<Active>, background: watch::Receiver<bool>) {
    if !*background.borrow() {
        // Started with the account.
        active
            .tasks
            .spawn_tracked(position_found(active.clone(), Instant::now()));
    }
    follow_state(
        &active.briefly.state,
        background,
        || active.ended.get(),
        || async {
            active.save_kept(true).await;
        },
        || active.sync.stop(),
        |doing, goes_on| {
            let active = &active;
            async move {
                let runs = matches!(active.sync.state().get(), SyncState::Running);
                if !(goes_on && runs) {
                    // Before the first request, so that its answer counts.
                    active.client.was_away();
                }
                // Before it starts: one that may not start over sends nothing
                // without a position, also where the SDK starts it again by
                // itself.
                let room_list = active.sync.room_list_service();
                room_list.may_start_over(doing == Doing::Front);
                // Messages that can be read come also while the homeserver
                // fails over the keys.
                active
                    .sync
                    .room_list_may_go_on_alone(doing == Doing::Brief)
                    .await;
                if doing == Doing::Front {
                    active.briefly.named.lock().unwrap().clear();
                    active.timelines.subscribe_also_no_more();
                    active
                        .tasks
                        .spawn_tracked(position_found(active.clone(), Instant::now()));
                }
                active.sync.start().await;
            }
        },
    )
    .await;
}

/// `left` is waited for each time the app went to the background, before
/// anything else. `start` is told what the sync is to do now, and whether it
/// goes on with the brief sync that runs.
async fn follow_state<
    Left: Future<Output = ()>,
    Stop: Future<Output = ()>,
    Start: Future<Output = ()>,
>(
    state: &watch::Sender<State>,
    mut background: watch::Receiver<bool>,
    ended: impl Fn() -> bool,
    left: impl Fn() -> Left,
    stop: impl Fn() -> Stop,
    start: impl Fn(Doing, bool) -> Start,
) {
    let mut changes = state.subscribe();
    // One may be asked for already: a push starts the app, and its sync is
    // wanted as soon as the account is restored.
    changes.mark_changed();
    loop {
        let mut came_or_went = tokio::select! {
            changed = background.changed() => {
                if changed.is_err() {
                    return;
                }
                true
            }
            // Never fails: the account holds the sender.
            _ = changes.changed() => false,
        };
        // The app may have come or gone at the same moment. Seen in one look:
        // a change between two would count as neither, and nothing would start
        // the sync of an app that came back.
        let away = {
            let now = background.borrow_and_update();
            came_or_went |= now.has_changed();
            *now
        };
        // The SDK stopped its sync, and whatever brings the session back
        // starts it.
        let over = ended();
        // The system may end the app from here on without a word. Also where
        // a brief sync follows at once: it stops nothing before its end. And
        // not at that end, which a push waits for.
        if came_or_went && away && !over {
            left().await;
        }
        let mut before = Doing::Stopped;
        let mut next = Doing::Stopped;
        // Said in one go with the look at the pushes: one that comes after
        // this sees a brief sync to wait for, one before it keeps it from
        // starting.
        state.send_if_modified(|state| {
            before = state.doing;
            next = match away {
                _ if over => Doing::Stopped,
                false => Doing::Front,
                true if state.wanted && state.pushes == 0 => Doing::Brief,
                true => Doing::Stopped,
            };
            // That it stopped is said once it has.
            let said = next != before && (over || next != Doing::Stopped);
            if said {
                state.doing = next;
            }
            said
        });
        // With the app in front all along, a session that came back had its
        // sync started by what brought it back.
        if over || (!came_or_went && (next == before || next == Doing::Front)) {
            continue;
        }
        match next {
            Doing::Stopped => {
                if before == Doing::Brief {
                    tracing::debug!("stopping the brief sync");
                } else {
                    tracing::info!("the app is in the background; stopping the sync");
                }
                // The account owns this task and can abort it on logout.
                // Keep the stop alive here so a foreground request starts only
                // after the SDK supervisor has finished stopping.
                stop().await;
                state.send_modify(|state| state.doing = Doing::Stopped);
            }
            Doing::Brief => {
                tracing::debug!("starting a brief sync");
                start(next, false).await;
            }
            Doing::Front => {
                tracing::info!("the app is back; starting the sync");
                start(next, before == Doing::Brief).await;
            }
        }
    }
}

/// Whether the account syncs with the app in front, and each change of that:
/// not a sync that runs briefly for a push.
pub(super) struct FrontSync {
    sync: eyeball::Subscriber<SyncState>,
    background: watch::Receiver<bool>,
}

impl FrontSync {
    pub(super) fn get(&self) -> bool {
        matches!(self.sync.get(), SyncState::Running) && !*self.background.borrow()
    }

    /// Waits for a change of the sync or of where the app is, and says how
    /// it is then. None once the account is gone.
    pub(super) async fn changed(&mut self) -> Option<bool> {
        tokio::select! {
            state = self.sync.next() => state.map(|_| ()),
            changed = self.background.changed() => changed.ok(),
        }?;
        Some(self.get())
    }
}

impl Active {
    /// Whether the sync runs with the app in front. A sync that runs for a
    /// moment in the background, or is about to stop there, tells the user
    /// nothing: the pushes do.
    pub(super) fn syncs_in_front(&self) -> bool {
        self.front_sync().get()
    }

    /// See [`FrontSync`].
    pub(super) fn front_sync(&self) -> FrontSync {
        FrontSync {
            sync: self.sync.state(),
            background: self.background_now.clone(),
        }
    }

    /// Waits until the app is in front: for work a sync gives rise to that
    /// only someone who uses the app has any good of.
    pub(super) async fn until_in_front(&self) {
        let mut background = self.background_now.clone();
        if background.wait_for(|away| !away).await.is_err() {
            // The account is gone, and this with it.
            std::future::pending::<()>().await;
        }
    }

    /// Whether the room list's sync was last left without a position.
    async fn lost_position(&self) -> bool {
        match self
            .client
            .state_store()
            .get_custom_value(LOST_POSITION)
            .await
        {
            Ok(lost) => lost.is_some(),
            Err(error) => {
                tracing::warn!(%error, "could not read whether the sync has a position");
                false
            }
        }
    }
}

/// Once the sync that starts with the app in front is answered, it has a
/// position again.
async fn position_found(active: Arc<Active>, since: Instant) {
    if !active.lost_position().await {
        return;
    }
    loop {
        let answer = active.client.next_sync_response();
        if active
            .sync
            .health()
            .room_list
            .answered
            .is_some_and(|at| at >= since)
        {
            break;
        }
        answer.await;
    }
    let removed = active
        .client
        .state_store()
        .remove_custom_value(LOST_POSITION)
        .await;
    if let Err(error) = removed {
        tracing::warn!(%error, "could not note that the sync has a position again");
    }
}

#[cfg(not(target_family = "wasm"))]
mod native {
    use std::collections::HashSet;

    use matrix_sdk::{SyncFailure, SyncHealth, SyncPhase, sync::RoomUpdates};
    use matrix_sdk_ui::room_list_service::State as RoomListState;
    use tokio::sync::broadcast;

    use super::*;
    use crate::push::BriefSync;

    impl Active {
        /// Syncs for a moment, by `deadline` at the latest; see the module.
        pub(crate) async fn sync_briefly(self: &Arc<Self>, deadline: Instant) -> BriefSync {
            let left = || deadline.saturating_duration_since(Instant::now());
            // One under way is waited for: it may bring what this one is for.
            let Ok(_turn) = matrix_sdk::timeout::timeout(self.briefly.turn.lock(), left()).await
            else {
                return BriefSync::OutOfTime;
            };
            let mut state = self.briefly.state.subscribe();
            let ends = state.borrow().ends;
            // The last push's fetch may still be finishing, and the sync of
            // an app that just left still be stopping.
            let quiet = state.wait_for(|state| state.pushes == 0 && state.doing == Doing::Stopped);
            let mut background = self.background_now.clone();
            tokio::select! {
                biased;
                _ = background.wait_for(|away| !away) => return BriefSync::InFront,
                _ = quiet => {}
                () = matrix_sdk::sleep::sleep(left()) => return BriefSync::OutOfTime,
            }
            if self.ended.get() {
                return BriefSync::Failed;
            }
            if self.briefly.recently() {
                return BriefSync::Recent;
            }
            if self.lost_position().await {
                return BriefSync::NoPosition;
            }
            // One that was cut short may have brought it all: the homeserver
            // would have nothing to answer another with.
            if self.named_came_already().await {
                return BriefSync::Completed;
            }
            // Asked for with the first request already.
            let mut rooms = super::super::warm::recent_rooms(&self.client, ROOMS);
            for (room_id, _) in &*self.briefly.named.lock().unwrap() {
                if !rooms.contains(room_id) {
                    rooms.push(room_id.clone());
                }
            }
            self.timelines.subscribe_also(rooms, &*self.sync).await;

            let updates = self.client.subscribe_to_all_room_updates();
            let before = self.sync.health();
            let since = Instant::now();
            let Some(wanted) = Wanted::ask(&self.briefly) else {
                return BriefSync::Cut;
            };
            let outcome = tokio::select! {
                biased;
                _ = background.wait_for(|away| !away) => BriefSync::InFront,
                _ = state.wait_for(|state| state.pushed != wanted.pushed || state.ends != ends) => {
                    BriefSync::Cut
                }
                outcome = self.briefly_synced(
                    since,
                    [before.room_list, before.encryption],
                    updates,
                ) => outcome,
                () = matrix_sdk::sleep::sleep(left()) => BriefSync::OutOfTime,
            };
            drop(wanted);
            // What arrived is stored once it has stopped.
            self.briefly
                .out_of_the_way(super::super::STOP_PATIENCE)
                .await;
            match outcome {
                BriefSync::Completed => {
                    *self.briefly.completed.lock().unwrap() =
                        Some((Instant::now(), crate::util::now_ms()));
                }
                BriefSync::NoPosition => self.note_lost_position().await,
                // They had their time: the next one does not wait for them.
                BriefSync::OutOfTime => self.briefly.named.lock().unwrap().clear(),
                _ => {}
            }
            tracing::debug!(?outcome, took = ?since.elapsed(), "a brief sync ended");
            outcome
        }

        /// Follows a brief sync that began at `since` until it brought
        /// everything, or cannot. `before`: how the two syncs fared then.
        async fn briefly_synced(
            &self,
            since: Instant,
            before: [SyncHealth; 2],
            mut updates: broadcast::Receiver<RoomUpdates>,
        ) -> BriefSync {
            let mut states = self.sync.state();
            let mut ran = None;
            // The rooms whose newest events came without all before them:
            // an event not among them is older, and known to be.
            let mut skipped = HashSet::new();
            // Whether a message came without its key, which the encryption
            // sync then has to bring: only for that is its answer waited for.
            let mut sealed = false;
            // When the messages were there.
            let mut listed = None;
            loop {
                // Made before the look, so that an answer right after it is
                // heard.
                let answer = self.client.next_sync_response();
                let state = states.get();
                let health = self.sync.health();
                let renews = renews(&health.encryption, &before[1], since);
                // The room list's sync ends over a request the homeserver
                // found fault with, and says so in its state a moment later.
                let ends =
                    was_turned_down(&health.room_list, &before[0], since) && !self.ended.get();
                if health.room_list.lacks_position {
                    return BriefSync::NoPosition;
                }
                if ends {
                    if self.position_unknown() {
                        return BriefSync::NoPosition;
                    }
                    // How the encryption sync fares meanwhile says nothing
                    // of that.
                    tokio::select! {
                        _ = states.next() => {}
                        () = matrix_sdk::sleep::sleep(LOOK_EVERY) => {}
                    }
                    continue;
                }
                match state {
                    SyncState::Running => {
                        ran.get_or_insert_with(Instant::now);
                    }
                    // Until it starts, it shows how the last one ended.
                    _ if ran.is_none() => {}
                    SyncState::Offline if renews && !self.position_unknown() => {
                        // It starts again.
                        ran = Some(Instant::now());
                    }
                    _ if self.position_unknown() => return BriefSync::NoPosition,
                    _ => return BriefSync::Failed,
                }
                // The room list goes on without the keys: that ends only one
                // that waits for a key.
                let goes_on = !sealed
                    && health.encryption.failure == Some(SyncFailure::Status(500))
                    && matches!(state, SyncState::Running);
                if failed_since(&health.room_list, &before[0], since)
                    || (!renews && !goes_on && failed_since(&health.encryption, &before[1], since))
                {
                    return BriefSync::Failed;
                }
                let held_back = ran.is_some_and(|at: Instant| at.elapsed() > HELD_BACK);
                if held_back && health.room_list.phase == SyncPhase::Stopped {
                    return BriefSync::Failed;
                }
                while let Some(rooms) = next_update(&mut updates) {
                    for (room_id, update) in rooms.joined {
                        sealed |= update.timeline.events.iter().any(|e| e.kind.is_utd());
                        if update.skipped_events() {
                            skipped.insert(room_id);
                        }
                    }
                }
                if answered_since(&health.room_list, since) {
                    listed.get_or_insert_with(Instant::now);
                }
                let keys_are_there = !sealed
                    || answered_since(&health.encryption, since)
                    || listed.is_some_and(|at: Instant| at.elapsed() > KEYS_WITHIN);
                if listed.is_some() && keys_are_there {
                    super::super::ledger::syncs_settled(&self.client).await;
                    if self.named_are_stored(&skipped).await {
                        return BriefSync::Completed;
                    }
                }
                tokio::select! {
                    () = answer => {}
                    _ = states.next() => {}
                    () = matrix_sdk::sleep::sleep(LOOK_EVERY) => {}
                }
            }
        }

        /// Whether the room list's sync ended because the homeserver no
        /// longer knows its position.
        fn position_unknown(&self) -> bool {
            matches!(
                self.sync.room_list_service().state().get(),
                RoomListState::Error { .. }
            ) && !self.ended.get()
        }

        async fn note_lost_position(&self) {
            tracing::info!(
                "the sync has no position; none runs in the background until the app is open"
            );
            let noted = self
                .client
                .state_store()
                .set_custom_value(LOST_POSITION, b"1".to_vec())
                .await;
            if let Err(error) = noted {
                tracing::warn!(%error, "could not note that the sync has no position");
            }
        }

        /// Whether every event the pushes named is stored, or will not be:
        /// deleted, of a room the account is not in, or left out for newer
        /// ones of its room (`skipped`). Those are named no more.
        async fn named_are_stored(&self, skipped: &HashSet<OwnedRoomId>) -> bool {
            let named = self.briefly.named.lock().unwrap().clone();
            let mut stored = HashSet::new();
            for (room_id, event_id) in &named {
                if skipped.contains(room_id)
                    || self.told.lock().unwrap().redacted.contains(event_id)
                    || self.has_stored(room_id, event_id).await
                {
                    stored.insert(event_id.clone());
                }
            }
            let mut left = self.briefly.named.lock().unwrap();
            left.retain(|(_, event_id)| !stored.contains(event_id));
            left.is_empty()
        }

        async fn has_stored(&self, room_id: &OwnedRoomId, event_id: &OwnedEventId) -> bool {
            match self.joined(room_id) {
                Some(room) => is_stored(&room, event_id).await,
                None => true,
            }
        }

        /// Whether pushes named events and each is stored. Those of a room
        /// the account is not in (an invitation) may still have to come.
        async fn named_came_already(&self) -> bool {
            let mut named = self.briefly.named.lock().unwrap().clone();
            let any = !named.is_empty();
            while let Some((room_id, event_id)) = named.pop() {
                match self.joined(&room_id) {
                    Some(room) if is_stored(&room, &event_id).await => {}
                    _ => return false,
                }
            }
            if any {
                self.briefly.named.lock().unwrap().clear();
            }
            any
        }
    }

    pub(super) async fn is_stored(room: &matrix_sdk::Room, event_id: &OwnedEventId) -> bool {
        let Some((cache, _handles)) = crate::util::room_event_cache(room).await else {
            return false;
        };
        matches!(cache.find_event(event_id).await, Ok(Some(_)))
    }

    fn next_update(updates: &mut broadcast::Receiver<RoomUpdates>) -> Option<RoomUpdates> {
        loop {
            match updates.try_recv() {
                Ok(rooms) => return Some(rooms),
                Err(broadcast::error::TryRecvError::Lagged(_)) => {}
                Err(_) => return None,
            }
        }
    }

    /// Whether the sync's homeserver answered it since, and the answer was
    /// taken in.
    pub(super) fn answered_since(health: &SyncHealth, since: Instant) -> bool {
        health.answered.is_some_and(|at| at >= since) && health.phase != SyncPhase::Handling
    }

    /// Whether the homeserver no longer knew the encryption sync's position:
    /// Tuwunel forgets it for the one a push makes to get a key. The SDK
    /// starts it again without one, which costs little: what was sent to the
    /// device has a token of its own. So for one such failure, not a second.
    fn renews(now: &SyncHealth, before: &SyncHealth, since: Instant) -> bool {
        was_turned_down(now, before, since) && now.failed == before.failed + 1
    }

    /// Whether the homeserver found fault with a request since, as with a
    /// position it does not know.
    fn was_turned_down(now: &SyncHealth, before: &SyncHealth, since: Instant) -> bool {
        failed_since(now, before, since) && now.failure == Some(SyncFailure::Status(400))
    }

    /// Whether a request of the sync failed or was refused since. What is
    /// counted before it stays counted until an answer comes.
    pub(super) fn failed_since(now: &SyncHealth, before: &SyncHealth, since: Instant) -> bool {
        let answered = now.answered.is_some_and(|at| at >= since);
        now.refused.is_some_and(|at| at >= since)
            || now.failed > if answered { 0 } else { before.failed }
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::executor::spawn;
    use tokio::sync::mpsc;

    use super::*;

    /// What a test's sync was told to do, in order.
    #[derive(Debug, PartialEq, Eq)]
    enum Told {
        Left,
        Start { doing: Doing, goes_on: bool },
        Stop,
    }

    /// A sync whose stop takes until the test lets it end.
    struct Rig {
        briefly: Arc<Briefly>,
        background: watch::Sender<bool>,
        ended: watch::Sender<bool>,
        /// Whether a stop ends.
        stops: watch::Sender<bool>,
        told: mpsc::UnboundedReceiver<Told>,
        task: matrix_sdk::executor::JoinHandle<()>,
    }

    impl Rig {
        fn new(in_background: bool) -> Self {
            let briefly = Arc::new(Briefly::new(in_background));
            let (background, away) = watch::channel(in_background);
            let (ended, is_ended) = watch::channel(false);
            let (stops, stopped) = watch::channel(true);
            let (tell, told) = mpsc::unbounded_channel();
            let task = spawn({
                let briefly = briefly.clone();
                async move {
                    follow_state(
                        &briefly.state,
                        away,
                        || *is_ended.borrow(),
                        || {
                            let tell = tell.clone();
                            async move { tell.send(Told::Left).unwrap() }
                        },
                        || {
                            let mut stopped = stopped.clone();
                            let tell = tell.clone();
                            async move {
                                tell.send(Told::Stop).unwrap();
                                stopped.wait_for(|done| *done).await.unwrap();
                            }
                        },
                        |doing, goes_on| {
                            let tell = tell.clone();
                            async move {
                                tell.send(Told::Start { doing, goes_on }).unwrap();
                            }
                        },
                    )
                    .await;
                }
            });
            Self {
                briefly,
                background,
                ended,
                stops,
                told,
                task,
            }
        }

        async fn next(&mut self) -> Told {
            tokio::time::timeout(Duration::from_secs(5), self.told.recv())
                .await
                .expect("the sync was told to do something")
                .unwrap()
        }

        /// Nothing is asked of the sync for a while.
        async fn nothing(&mut self) {
            let more =
                tokio::time::timeout(super::super::STOP_PATIENCE * 2, self.told.recv()).await;
            assert!(more.is_err(), "asked of the sync: {more:?}");
        }

        fn doing(&self) -> Doing {
            self.briefly.state.borrow().doing
        }
    }

    const FRONT: Told = Told::Start {
        doing: Doing::Front,
        goes_on: false,
    };
    const BRIEF: Told = Told::Start {
        doing: Doing::Brief,
        goes_on: false,
    };

    #[tokio::test(start_paused = true)]
    async fn resume_waits_for_a_slow_background_stop() {
        let mut rig = Rig::new(false);
        rig.stops.send_replace(false);
        rig.background.send_replace(true);
        assert_eq!(rig.next().await, Told::Left);
        assert_eq!(rig.next().await, Told::Stop);
        rig.background.send_replace(false);
        // A start while the supervisor is still stopping can do nothing.
        rig.nothing().await;
        rig.stops.send_replace(true);
        assert_eq!(rig.next().await, FRONT);
        assert_eq!(rig.doing(), Doing::Front);
        drop(rig.background);
        rig.task.await.unwrap();
    }

    /// The app comes back at any moment around the end of the stop, also just
    /// as the loop looks at what that end changed: the sync starts each time.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn no_return_is_lost_as_the_stop_ends() {
        let mut rig = Rig::new(false);
        for n in 0..50_000 {
            rig.background.send_replace(true);
            assert_eq!(rig.next().await, Told::Left);
            assert_eq!(rig.next().await, Told::Stop);
            for _ in 0..n % 200 {
                std::hint::spin_loop();
            }
            rig.background.send_replace(false);
            assert_eq!(rig.next().await, FRONT, "round {n}");
        }
    }

    /// The sync runs while a brief one is asked for, in the background only.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(start_paused = true)]
    async fn a_brief_sync_starts_and_stops_the_sync() {
        let mut rig = Rig::new(true);
        let briefly = rig.briefly.clone();
        let wanted = Wanted::ask(&briefly).expect("no push is under way");
        assert_eq!(rig.next().await, BRIEF);
        assert_eq!(rig.doing(), Doing::Brief);
        rig.nothing().await;
        drop(wanted);
        assert_eq!(rig.next().await, Told::Stop);
        briefly.out_of_the_way(Duration::from_secs(1)).await;
        assert_eq!(rig.doing(), Doing::Stopped);

        // With the app in front the sync runs already.
        rig.background.send_replace(false);
        assert_eq!(rig.next().await, FRONT);
        drop(Wanted::ask(&briefly).expect("no push is under way"));
        rig.nothing().await;
        assert_eq!(rig.doing(), Doing::Front);
    }

    /// The app left for a brief sync asked for already: it left all the
    /// same, before that starts, and not once more as it ends.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(start_paused = true)]
    async fn an_app_that_leaves_into_a_brief_sync_has_left() {
        let mut rig = Rig::new(false);
        let briefly = rig.briefly.clone();
        rig.background.send_replace(true);
        let wanted = Wanted::ask(&briefly).expect("no push is under way");
        assert_eq!(rig.next().await, Told::Left);
        assert_eq!(rig.next().await, BRIEF);
        drop(wanted);
        assert_eq!(rig.next().await, Told::Stop);
        rig.nothing().await;
        assert_eq!(rig.doing(), Doing::Stopped);
    }

    /// The app opened during a brief sync goes on with it: it is not
    /// stopped, and its end stops nothing.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(start_paused = true)]
    async fn the_app_opened_during_a_brief_sync_goes_on_with_it() {
        let mut rig = Rig::new(true);
        let briefly = rig.briefly.clone();
        let wanted = Wanted::ask(&briefly).expect("no push is under way");
        assert_eq!(rig.next().await, BRIEF);
        rig.background.send_replace(false);
        assert_eq!(
            rig.next().await,
            Told::Start {
                doing: Doing::Front,
                goes_on: true
            }
        );
        drop(wanted);
        rig.nothing().await;
        assert_eq!(rig.doing(), Doing::Front);
        // Left again, it stops as ever.
        rig.background.send_replace(true);
        assert_eq!(rig.next().await, Told::Left);
        assert_eq!(rig.next().await, Told::Stop);
    }

    /// A push ends the brief sync under way and waits for its end, and none
    /// starts while one is handled.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(start_paused = true)]
    async fn a_push_ends_a_brief_sync_and_keeps_others_from_starting() {
        let mut rig = Rig::new(true);
        let briefly = rig.briefly.clone();
        let wanted = Wanted::ask(&briefly).expect("no push is under way");
        assert_eq!(rig.next().await, BRIEF);

        rig.stops.send_replace(false);
        let push = briefly.push();
        assert_eq!(rig.next().await, Told::Stop);
        let waiting = spawn({
            let briefly = briefly.clone();
            async move { briefly.out_of_the_way(Duration::from_secs(3600)).await }
        });
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(
            !waiting.is_finished(),
            "went on beside a sync still stopping"
        );
        rig.stops.send_replace(true);
        waiting.await.unwrap();

        // The one asked for before does not start again after the push
        // either: its owner saw the push and gives up.
        assert!(Wanted::ask(&briefly).is_none());
        drop(wanted);
        drop(push);
        rig.nothing().await;
        assert_eq!(rig.doing(), Doing::Stopped);
        let _wanted = Wanted::ask(&briefly).expect("the push is done with");
        assert_eq!(rig.next().await, BRIEF);
    }

    /// A push waits for no longer than it is told to, whatever the stop does.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(start_paused = true)]
    async fn a_push_does_not_wait_for_a_stop_that_hangs() {
        let mut rig = Rig::new(true);
        let briefly = rig.briefly.clone();
        let _wanted = Wanted::ask(&briefly).expect("no push is under way");
        assert_eq!(rig.next().await, BRIEF);
        rig.stops.send_replace(false);
        let _push = briefly.push();
        let began = tokio::time::Instant::now();
        briefly.out_of_the_way(Duration::from_secs(2)).await;
        assert_eq!(began.elapsed(), Duration::from_secs(2));
    }

    /// An ended session is not synced, and one that came back stops and
    /// starts as before.
    #[tokio::test(start_paused = true)]
    async fn an_ended_session_is_left_alone() {
        let mut rig = Rig::new(false);
        rig.ended.send_replace(true);
        rig.background.send_replace(true);
        rig.nothing().await;
        #[cfg(not(target_family = "wasm"))]
        {
            let briefly = rig.briefly.clone();
            let _wanted = Wanted::ask(&briefly).expect("no push is under way");
            rig.nothing().await;
        }
        rig.background.send_replace(false);
        rig.nothing().await;
        // The session came back with the app in front, and what brought it
        // back started the sync.
        rig.ended.send_replace(false);
        rig.background.send_replace(true);
        assert_eq!(rig.next().await, Told::Left);
        assert_eq!(rig.next().await, Told::Stop);
        rig.background.send_replace(false);
        assert_eq!(rig.next().await, FRONT);
    }

    #[cfg(not(target_family = "wasm"))]
    #[test]
    fn a_completed_one_counts_by_both_clocks() {
        let at = Instant::now();
        let at_ms = 1_000_000_000;
        let completed = Some((at, at_ms));
        let recently = |seconds: u64, wall_seconds: i64| {
            completed_recently(
                completed,
                at + Duration::from_secs(seconds),
                at_ms.saturating_add_signed(wall_seconds * 1000),
            )
        };
        assert!(!completed_recently(None, at, at_ms));
        assert!(recently(0, 0));
        assert!(recently(59, 59));
        assert!(!recently(60, 60));
        // The device slept: the first clock stood still.
        assert!(!recently(5, 600));
        // The wall clock was set back.
        assert!(recently(5, -600));
        assert!(!recently(61, -600));
    }

    #[test]
    fn only_so_many_named_events_are_kept() {
        let briefly = Briefly::new(true);
        let room = matrix_sdk::ruma::room_id!("!hall:example.org");
        let event = |n: usize| OwnedEventId::try_from(format!("$event{n}:example.org")).unwrap();
        for n in 0..NAMED_KEPT + 2 {
            briefly.named(room.to_owned(), event(n));
            briefly.named(room.to_owned(), event(n));
        }
        let named = briefly.named.lock().unwrap();
        assert_eq!(named.len(), NAMED_KEPT);
        assert_eq!(named[0].1, event(2));
    }

    /// Against a homeserver that knows one room.
    #[cfg(not(target_family = "wasm"))]
    mod synced {
        use matrix_sdk::ruma::{event_id, room_id};
        use serde_json::{Value, json};

        use super::*;
        use crate::{
            account::{AccountBackend, auth::tests::signed_in, fake},
            push::BriefSync,
        };

        const ROOM: &str = "!hall:example.org";
        const SYNC: &str = "/_matrix/client/unstable/org.matrix.simplified_msc3575/sync";

        #[derive(Default)]
        struct Homeserver {
            /// The room's messages: a position is how many of them the
            /// client has, and one.
            messages: Vec<Value>,
            /// What every sync is answered with, instead.
            refuses: Option<(u16, Value)>,
            /// Whether the answers wait.
            holds: bool,
            /// Every request of the room list's sync: whether it had a
            /// position, and its body.
            asked: Vec<(bool, Value)>,
            /// Whether the encryption sync's position is known no more.
            forgot: bool,
            /// Whether the room list's is, until it is asked without one: a
            /// homeserver that keeps them in memory was started again.
            forgot_rooms: bool,
            /// Whether the encryption sync, with nothing to be told, is
            /// answered only once its long poll is over.
            quiet: bool,
            /// Whether it fails over every request of the encryption sync,
            /// and answers the room list's a moment later.
            fails_keys: bool,
        }

        type Shared = Arc<Mutex<Homeserver>>;

        fn message(id: &str) -> Value {
            json!({
                "type": "m.room.message", "event_id": id, "sender": "@friend:example.org",
                "origin_server_ts": 1_000_000,
                "content": { "msgtype": "m.text", "body": "Hello" },
            })
        }

        /// A message whose key this device does not have.
        fn sealed(id: &str) -> Value {
            json!({
                "type": "m.room.encrypted", "event_id": id, "sender": "@friend:example.org",
                "origin_server_ts": 1_000_000,
                "content": {
                    "algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "AwgAEnACgAkLmt6qF84IK++J",
                    "session_id": "X3lUlvLELLYxeTx4yOVu6UDpasGEVO0Jbu+QFnm0cKQ",
                    "sender_key": "IlRMeOPX2e0MurIyfWEucYBRVOEEUMrOHqn/8mLqMjA", "device_id": "OTHER",
                },
            })
        }

        fn member(user: &str) -> Value {
            json!({
                "type": "m.room.member", "event_id": format!("$member{user}"),
                "sender": user, "state_key": user, "origin_server_ts": 1_000,
                "content": { "membership": "join" },
            })
        }

        fn answer(server: &Shared, request: &fake::Received) -> Option<(u16, Value)> {
            if request.path == "/_matrix/client/v3/joined_rooms" {
                return Some((200, json!({ "joined_rooms": [ROOM] })));
            }
            if request.path != SYNC {
                return None;
            }
            assert!(
                !request.target.contains("set_presence=online"),
                "shown as online: {}",
                request.target
            );
            let position = request
                .target
                .split_once("pos=")
                .map(|(_, rest)| rest.split('&').next().unwrap().parse::<usize>().unwrap());
            let room_list = request.body["conn_id"] == json!("room-list");
            {
                let mut server = server.lock().unwrap();
                if room_list {
                    server
                        .asked
                        .push((position.is_some(), request.body.clone()));
                    if server.forgot_rooms && position.is_some() {
                        return Some((
                            400,
                            json!({ "errcode": "M_UNKNOWN_POS", "error": "no such position" }),
                        ));
                    }
                    server.forgot_rooms = false;
                } else if position.is_none() {
                    server.forgot = false;
                } else if server.forgot {
                    return Some((
                        400,
                        json!({ "errcode": "M_UNKNOWN_POS", "error": "no such position" }),
                    ));
                }
                if let Some(refusal) = &server.refuses {
                    return Some(refusal.clone());
                }
                if server.fails_keys && !room_list {
                    return Some((500, json!({ "errcode": "M_UNKNOWN", "error": "no keys" })));
                }
            }
            if server.lock().unwrap().fails_keys {
                std::thread::sleep(Duration::from_millis(300));
            }
            // As long as a homeserver holds a long poll, at most.
            for _ in 0..300 {
                if room_list || !server.lock().unwrap().quiet {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            // Nothing new is answered after a while, as a long poll is; what
            // is held only once it is let go.
            let mut looks = 0;
            loop {
                let (holds, news) = {
                    let server = server.lock().unwrap();
                    let has = position.map_or(0, |position| position - 1);
                    (server.holds, room_list && server.messages.len() > has)
                };
                if (!holds && (news || looks >= 20)) || looks >= 600 {
                    break;
                }
                looks += 1;
                std::thread::sleep(Duration::from_millis(if holds { 100 } else { 10 }));
            }
            if !room_list {
                return Some((200, json!({ "pos": "1", "extensions": {} })));
            }
            let server = server.lock().unwrap();
            let has = position.map_or(0, |position| position - 1);
            let news = &server.messages[has.min(server.messages.len())..];
            let mut rooms = json!({});
            if !news.is_empty() || position.is_none() {
                rooms[ROOM] = json!({
                    "initial": position.is_none(), "membership": "join",
                    "bump_stamp": server.messages.len(), "timeline": news,
                    "limited": false, "prev_batch": "before",
                });
                if position.is_none() {
                    rooms[ROOM]["required_state"] = json!([
                        { "type": "m.room.create", "event_id": "$create", "state_key": "",
                          "sender": "@friend:example.org", "origin_server_ts": 1,
                          "content": { "room_version": "11" } },
                        member("@me:example.org"), member("@friend:example.org"),
                    ]);
                }
            }
            Some((
                200,
                json!({
                    "pos": (server.messages.len() + 1).to_string(),
                    "lists": { "all_rooms": { "count": 1 } }, "rooms": rooms,
                }),
            ))
        }

        struct Signed {
            server: Shared,
            account: AccountBackend,
            active: Arc<Active>,
            log: fake::Log,
            dir: std::path::PathBuf,
        }

        async fn until(what: &str, check: impl AsyncFn() -> bool) {
            for _ in 0..500 {
                if check().await {
                    return;
                }
                matrix_sdk::sleep::sleep(Duration::from_millis(20)).await;
            }
            panic!("timed out: {what}");
        }

        /// An account that synced in front and is in the background since.
        async fn away() -> Signed {
            let server = Shared::default();
            server.lock().unwrap().messages.push(message("$first"));
            let (account, active, dir, log) = signed_in({
                let server = server.clone();
                move |request| answer(&server, request)
            })
            .await;
            let signed = Signed {
                server,
                account,
                active,
                log,
                dir,
            };
            until("the first message", async || signed.has("$first").await).await;
            until("the rooms compared", async || {
                let log = signed.log.lock().unwrap();
                log.iter().any(|line| line.contains("/joined_rooms"))
            })
            .await;
            signed.leave().await;
            // The open app's last requests are out: the presence of one who
            // left, and what a start asks once.
            until("no more requests", async || {
                // Not the keys, which the server here has none of: those are
                // asked for again and again.
                let logged = || {
                    let log = signed.log.lock().unwrap();
                    log.iter().filter(|line| !line.contains("/keys/")).count()
                };
                let before = logged();
                matrix_sdk::sleep::sleep(Duration::from_secs(1)).await;
                logged() == before
            })
            .await;
            signed
        }

        impl Signed {
            async fn has(&self, id: &str) -> bool {
                let event_id = OwnedEventId::try_from(id).unwrap();
                match self.active.client.get_room(room_id!("!hall:example.org")) {
                    Some(room) => super::super::native::is_stored(&room, &event_id).await,
                    None => false,
                }
            }

            fn doing(&self) -> Doing {
                self.active.briefly.state.borrow().doing
            }

            async fn leave(&self) {
                self.account.set_background(true);
                until("the sync to stop", async || self.doing() == Doing::Stopped).await;
            }

            async fn pushed(&self, id: &str) {
                self.pushed_as(id, message(id)).await;
            }

            async fn pushed_as(&self, id: &str, event: Value) {
                self.server.lock().unwrap().messages.push(event);
                self.active.briefly.named(
                    room_id!("!hall:example.org").to_owned(),
                    OwnedEventId::try_from(id).unwrap(),
                );
            }

            async fn sync(&self) -> BriefSync {
                self.active
                    .sync_briefly(Instant::now() + Duration::from_secs(10))
                    .await
            }

            fn asked(&self) -> usize {
                self.server.lock().unwrap().asked.len()
            }

            async fn end(self) {
                {
                    let mut server = self.server.lock().unwrap();
                    (server.holds, server.quiet) = (false, false);
                }
                drop((self.account, self.active));
                let _ = std::fs::remove_dir_all(self.dir);
            }
        }

        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn it_stores_what_a_push_named_and_rests() {
            let signed = away().await;
            signed.pushed("$second").await;
            let (asked, logged) = (signed.asked(), signed.log.lock().unwrap().len());
            assert!(!signed.has("$second").await);
            assert_eq!(signed.sync().await, BriefSync::Completed);
            assert!(signed.has("$second").await);
            assert_eq!(signed.doing(), Doing::Stopped);
            {
                let server = signed.server.lock().unwrap();
                let (had_position, body) = &server.asked[asked];
                assert!(had_position, "went on from where it stopped");
                assert!(
                    body["room_subscriptions"][ROOM].is_object(),
                    "the rooms with the latest activity come whole: {body}"
                );
            }
            // It marks nothing as read, tells nobody that the user is there
            // and asks for no more than it needs.
            for request in &signed.log.lock().unwrap()[logged..] {
                assert!(
                    request.contains("/sync") || request.contains("/keys/"),
                    "beside the sync: {request}"
                );
            }
            // No other so soon, whatever comes, and nothing runs on. The last
            // request of the one that ended, given up with it, may only now
            // reach the homeserver.
            matrix_sdk::sleep::sleep(Duration::from_millis(500)).await;
            let asked = signed.asked();
            signed.pushed("$third").await;
            assert_eq!(signed.sync().await, BriefSync::Recent);
            matrix_sdk::sleep::sleep(Duration::from_millis(500)).await;
            assert_eq!(signed.asked(), asked);
            // With the app in front there is none, and it brings the rest.
            signed.account.set_background(false);
            until("the third message", async || signed.has("$third").await).await;
            assert_eq!(signed.sync().await, BriefSync::InFront);
            signed.end().await;
        }

        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn a_push_or_the_end_of_the_work_cuts_it() {
            let signed = away().await;
            signed.server.lock().unwrap().holds = true;
            signed.pushed("$second").await;
            for by in ["a push", "a push that is over at once", "the end"] {
                let asked = signed.asked();
                let syncing = spawn({
                    let active = signed.active.clone();
                    async move {
                        active
                            .sync_briefly(Instant::now() + Duration::from_secs(10))
                            .await
                    }
                });
                until("a request", async || signed.asked() > asked).await;
                let began = Instant::now();
                if by == "a push" {
                    let _push = signed.active.briefly.push();
                    signed
                        .active
                        .briefly
                        .out_of_the_way(Duration::from_secs(5))
                        .await;
                    assert_eq!(signed.doing(), Doing::Stopped);
                } else if by == "the end" {
                    signed.active.briefly.end();
                } else {
                    drop(signed.active.briefly.push());
                }
                assert_eq!(syncing.await.unwrap(), BriefSync::Cut, "by {by}");
                let took = began.elapsed();
                assert!(took < crate::account::STOP_PATIENCE, "{took:?} by {by}");
            }
            // One that was cut does not count as one.
            signed.server.lock().unwrap().holds = false;
            assert_eq!(signed.sync().await, BriefSync::Completed);
            assert!(signed.has("$second").await);
            signed.end().await;
        }

        /// The app opened meanwhile goes on with the sync that runs.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn the_app_opens_into_it() {
            let signed = away().await;
            signed.server.lock().unwrap().holds = true;
            signed.pushed("$second").await;
            let asked = signed.asked();
            let syncing = spawn({
                let active = signed.active.clone();
                async move {
                    active
                        .sync_briefly(Instant::now() + Duration::from_secs(10))
                        .await
                }
            });
            until("a request", async || signed.asked() > asked).await;
            signed.account.set_background(false);
            assert_eq!(syncing.await.unwrap(), BriefSync::InFront);
            signed.server.lock().unwrap().holds = false;
            until("the message", async || signed.has("$second").await).await;
            assert_eq!(signed.doing(), Doing::Front);
            signed.end().await;
        }

        /// A homeserver that refuses is asked once by each sync, not again.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn a_refusal_ends_it() {
            let signed = away().await;
            signed.pushed("$second").await;
            let mut asked = signed.asked();
            for refusal in [
                (502, json!({})),
                (
                    429,
                    json!({
                        "errcode": "M_LIMIT_EXCEEDED", "error": "slow",
                        "retry_after_ms": 300_000,
                    }),
                ),
            ] {
                signed.server.lock().unwrap().refuses = Some(refusal);
                // Not `OutOfTime`: it did not wait for its time to end.
                assert_eq!(signed.sync().await, BriefSync::Failed);
                asked += 1;
                assert_eq!(signed.asked(), asked);
            }
            // It asked to be left alone: the next one keeps to that, and
            // does not wait it out.
            signed.server.lock().unwrap().refuses = None;
            assert_eq!(signed.sync().await, BriefSync::Failed);
            assert_eq!(signed.asked(), asked);
            assert!(!signed.active.lost_position().await);
            signed.end().await;
        }

        /// Without a position only the open app syncs: the homeserver would
        /// put everything together from the start, for every device that gets
        /// a push after it was started again. Not even one such request goes
        /// out from the background.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn a_lost_position_waits_for_the_app() {
            let signed = away().await;
            signed.pushed("$second").await;
            signed.server.lock().unwrap().forgot_rooms = true;
            let asked = signed.asked();
            let with_position = || {
                let server = signed.server.lock().unwrap();
                server.asked[asked..]
                    .iter()
                    .map(|(has, _)| *has)
                    .collect::<Vec<_>>()
            };
            assert_eq!(signed.sync().await, BriefSync::NoPosition);
            assert_eq!(with_position(), [true], "asked without a position");
            assert!(signed.active.lost_position().await);
            assert_eq!(signed.sync().await, BriefSync::NoPosition);
            // Nor where nothing says that the position was lost: the process
            // ended before that was written.
            let store = signed.active.client.state_store();
            store.remove_custom_value(LOST_POSITION).await.unwrap();
            assert_eq!(signed.sync().await, BriefSync::NoPosition);
            assert_eq!(with_position(), [true], "asked without a position");
            assert!(signed.active.lost_position().await);

            signed.account.set_background(false);
            until("the position", async || {
                !signed.active.lost_position().await
            })
            .await;
            assert_eq!(with_position()[..2], [true, false]);
            // It has a position from the answer on, which is taken in after.
            until("the message", async || signed.has("$second").await).await;
            signed.leave().await;
            signed.pushed("$third").await;
            assert_eq!(signed.sync().await, BriefSync::Completed);
            assert!(signed.has("$third").await);
            signed.end().await;
        }

        /// The app opened while a brief sync has no position asks at once.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn the_app_opens_into_one_without_a_position() {
            let signed = away().await;
            signed.pushed("$second").await;
            signed.server.lock().unwrap().forgot_rooms = true;
            let asked = signed.asked();
            let syncing = spawn({
                let active = signed.active.clone();
                async move {
                    active
                        .sync_briefly(Instant::now() + Duration::from_secs(10))
                        .await
                }
            });
            until("a request", async || signed.asked() > asked).await;
            signed.account.set_background(false);
            let outcome = syncing.await.unwrap();
            assert!(
                matches!(outcome, BriefSync::InFront | BriefSync::NoPosition),
                "{outcome:?}"
            );
            until("the message", async || signed.has("$second").await).await;
            assert_eq!(signed.doing(), Doing::Front);
            signed.end().await;
        }

        /// A position the homeserver does not know is counted as a failure
        /// a moment before the state of the room list's sync says what it
        /// was. A look in between is no word of an ordinary failure, after
        /// which the next push would try again.
        #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
        async fn a_lost_position_is_no_failure_before_the_sync_says_why() {
            let signed = away().await;
            signed.pushed("$second").await;
            signed.server.lock().unwrap().forgot_rooms = true;
            let failed = || signed.active.sync.health().room_list.failed;
            let before = failed();
            // While this is read, the sync cannot say anything.
            let state = signed.active.sync.room_list_service().state();
            let read = state.read();
            let syncing = spawn({
                let active = signed.active.clone();
                async move {
                    active
                        .sync_briefly(Instant::now() + Duration::from_secs(10))
                        .await
                }
            });
            // This thread runs no other task, and what waits for the state
            // meanwhile may hold up the timers.
            let until = Instant::now() + Duration::from_secs(8);
            while failed() == before {
                assert!(Instant::now() < until, "nothing failed");
                std::thread::sleep(Duration::from_millis(1));
            }
            // Many looks long.
            std::thread::sleep(LOOK_EVERY * 10);
            let early = syncing.is_finished();
            drop(read);
            assert_eq!(syncing.await.unwrap(), BriefSync::NoPosition);
            assert!(!early, "it was known before the sync said why");
            assert!(signed.active.lost_position().await);
            signed.end().await;
        }

        /// Without its position the encryption sync starts over by itself
        /// when a key is needed, and the room list goes on from its own.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn an_encryption_sync_forgotten_starts_over() {
            let signed = away().await;
            signed.pushed_as("$second", sealed("$second")).await;
            signed.server.lock().unwrap().forgot = true;
            let asked = signed.asked();
            assert_eq!(signed.sync().await, BriefSync::Completed);
            assert!(signed.has("$second").await);
            {
                let server = signed.server.lock().unwrap();
                assert!(!server.forgot);
                assert!(server.asked[asked..].iter().all(|(position, _)| *position));
            }
            signed.end().await;
        }

        /// A homeserver that fails over the encryption sync alone keeps no
        /// message from coming; one whose key is missing is not waited for.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn a_homeserver_that_fails_over_keys_ends_it_for_a_sealed_message_only() {
            let signed = away().await;
            signed.server.lock().unwrap().fails_keys = true;
            for id in ["$second", "$third"] {
                *signed.active.briefly.completed.lock().unwrap() = None;
                signed.pushed_as(id, message(id)).await;
                assert_eq!(signed.sync().await, BriefSync::Completed);
                assert!(signed.has(id).await);
            }
            *signed.active.briefly.completed.lock().unwrap() = None;
            signed.pushed_as("$sealed", sealed("$sealed")).await;
            assert_eq!(signed.sync().await, BriefSync::Failed);
            signed.end().await;
        }

        /// A homeserver that has nothing for the encryption sync may say so
        /// only when its long poll is over. That holds the sync up for no
        /// message that can be read, and for one that cannot, only for as
        /// long as its key may take.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn a_homeserver_silent_about_keys_holds_it_up_for_a_sealed_message_only() {
            let signed = away().await;
            signed.server.lock().unwrap().quiet = true;
            let sync = async |id: &str, event: Value| {
                *signed.active.briefly.completed.lock().unwrap() = None;
                signed.pushed_as(id, event).await;
                let began = Instant::now();
                assert_eq!(signed.sync().await, BriefSync::Completed);
                let took = began.elapsed();
                assert!(signed.has(id).await);
                took
            };
            // The shortest of three: a busy machine may hold one up.
            let mut quickest = Duration::MAX;
            for id in ["$second", "$third", "$fourth"] {
                if quickest >= KEYS_WITHIN {
                    quickest = sync(id, message(id)).await;
                }
            }
            assert!(quickest < KEYS_WITHIN, "{quickest:?}");
            let took = sync("$sealed", sealed("$sealed")).await;
            assert!(took >= KEYS_WITHIN, "{took:?}");
            signed.end().await;
        }

        /// What a sync that was cut had stored already is not waited for.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn what_came_already_needs_no_sync() {
            let signed = away().await;
            signed.active.briefly.named(
                room_id!("!hall:example.org").to_owned(),
                event_id!("$first").to_owned(),
            );
            let asked = signed.asked();
            assert_eq!(signed.sync().await, BriefSync::Completed);
            assert_eq!(signed.asked(), asked);
            signed.end().await;
        }
    }
}
