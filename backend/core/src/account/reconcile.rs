//! Fills in what a homeserver's sync leaves out, and settles what it says
//! that may be out of date.
//!
//! First, the SDK's set of joined rooms is kept equal to the homeserver's.
//!
//! Sliding sync tells a client that it left a room by sending the room once
//! more with the leave event. That signal can be lost: some servers never
//! send it (Continuwuity, after a kick or a ban), and Synapse drops it when
//! it resets a sliding sync session that was offline for long. The SDK then
//! lists rooms the account is no longer in, forever. So the backend asks the
//! homeserver:
//!
//! - about every room, after startup, from time to time, and at once when
//!   the room list's count of rooms falls or comes below the rooms this
//!   device has as joined, invited or knocking (`reconcile_task`): it
//!   compares with `GET /joined_rooms`, then asks about each room that
//!   differs on its own. Continuwuity sends nothing about a room the account
//!   was kicked or banned from, but takes it out of that count in the same
//!   moment, so the room closes as soon as a sync that says the leave would
//!   have closed it;
//!   A room on that list this device has never heard of is asked for in the
//!   sync (`bring_in`), also a moment after the count rises above the rooms
//!   here: Continuwuity sends nothing about a room that was made and joined
//!   on another device between two of its answers, but counts it;
//! - about one room, when the homeserver refused something the account did
//!   there as if it were not in it (`check_in_background`), and when the UI
//!   asks (`room.checkMembership`, for the room on screen): `check_room`.
//!
//! Second, a sync response the homeserver put together before this client
//! joined, left or knocked on a room can arrive after the answer to that
//! request, and say an invitation over a room just joined, or a join over a
//! room just left. The SDK does not apply such a membership: it keeps the
//! room as the request left it and marks the room's membership as in doubt
//! (stored, so that a restart finishes the question). A room in doubt is
//! asked about at once (`doubt_task`), and so is every room shown as an
//! invitation at startup.
//!
//! Every question goes the same way (`settle_membership`): the SDK asks the
//! homeserver what the account's membership of the room is now, without a
//! classic sync (`Client::ask_own_membership`), and records the answer as
//! the truth, under the lock the sync writes under,
//! unless the sync or this client changed the membership while the question
//! was on its way; then it asks again. One question about a room is out at a
//! time, whatever started it, none while the account is offline or the
//! homeserver limits them, and a room is asked about at most once per
//! `Checks::apart` unless it is in doubt (`Checks`). Nothing but reads go to
//! the homeserver: leaving through the SDK would also leave the room's
//! predecessors, which the account may still be in.
//!
//! The other gap filled here is the account's own membership of each room,
//! which some servers do not send; see `own_membership_task`.

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::Arc,
    time::Duration,
};

use dirac_protocol::BackendError;
use matrix_sdk::{
    Room, RoomState,
    reqwest::Method,
    ruma::{OwnedRoomId, RoomId, UserId, time::Instant},
    send_queue::LocalEchoContent,
    sleep::sleep,
};
use matrix_sdk_base::{QueueWedgeError, RoomInfoNotableUpdateReasons};
use matrix_sdk_ui::{room_list_service::RoomListLoadingState, sync_service::State as SyncState};
use serde_json::Value;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, broadcast::error::RecvError};

use super::{Active, room::MembersFor, stall::Reach};
use crate::error::{Context, Result};

/// How long after the room list loads the first comparison runs. Leaves that
/// the server does signal arrive within the first few sync responses.
const SETTLE: Duration = Duration::from_secs(20);
/// How often every room is compared after that. The room on screen, a room
/// where the homeserver refuses what the account does, and a room in doubt
/// are asked about on their own and at once, and every room is compared
/// `SETTLE` after the sync comes back from losing the homeserver, or from
/// its refusals for a minute or more (when a leave is most likely to have
/// been missed); this slow pass catches the rest.
const INTERVAL: Duration = Duration::from_secs(20 * 60);
/// How long after the room list's count of rooms says that rooms are missing
/// a pass starts, so that changes that come together are compared together.
/// (The SDK applies a response's rooms before its count: a leave that the
/// homeserver does send is applied by then.)
#[cfg(not(test))]
const NUDGE: Duration = Duration::from_millis(100);
#[cfg(test)]
const NUDGE: Duration = Duration::from_millis(50);
/// How long after the count rises above the rooms here a pass starts: the
/// rooms it counts mostly come by themselves.
#[cfg(not(test))]
const UNHEARD: Duration = Duration::from_secs(1);
#[cfg(test)]
const UNHEARD: Duration = Duration::from_millis(50);
/// How often, and how many times, it is looked whether a room asked for in
/// the sync came; opening a room here meanwhile undoes the asking.
#[cfg(not(test))]
const ARRIVAL_STEP: Duration = Duration::from_millis(500);
#[cfg(test)]
const ARRIVAL_STEP: Duration = Duration::from_millis(20);
const ARRIVAL_STEPS: usize = 40;
/// How many rooms one pass asks for in the sync.
const BROUGHT_IN: usize = 20;
/// How long after a pass that left rooms unsettled (`Pass::deferred`), or
/// one asked for by the count that could not compare, the next pass starts.
#[cfg(not(test))]
const DEFERRED: Duration = Duration::from_secs(2);
#[cfg(test)]
const DEFERRED: Duration = Duration::from_millis(50);
/// How long after a question about a room the next one may start, unless
/// the room is in doubt.
const APART: Duration = Duration::from_secs(30);
/// How often one question is asked again when the sync or this client
/// changed the membership while it was on its way.
const ASKS: usize = 3;
/// How long after a question about a room in doubt that got no answer it is
/// asked again; after the last, the room waits for the account to come back
/// online or for the next comparison.
#[cfg(not(test))]
const DOUBT_RETRIES: [Duration; 3] = [
    Duration::from_secs(2),
    Duration::from_secs(15),
    Duration::from_secs(120),
];
#[cfg(test)]
const DOUBT_RETRIES: [Duration; 3] = [
    Duration::from_millis(20),
    Duration::from_millis(50),
    Duration::from_millis(100),
];

/// How long after the sync brought an invitation the homeserver is asked
/// whether it still stands. One accepted on another device as it came can stay
/// an invitation here: Continuwuity sends nothing about the join when it fell
/// between the answer that brought the invitation and the next one.
#[cfg(not(test))]
const INVITED: Duration = Duration::from_secs(1);
#[cfg(test)]
const INVITED: Duration = Duration::from_millis(50);
/// How many invitations the homeserver is asked about at a time: an account
/// can have hundreds open, and each start asks about them all.
const INVITATIONS_AT_ONCE: usize = 4;

/// What the questions about the account's membership keep between them,
/// whatever started them: the UI, a refused command, a doubt, or a pass.
pub(crate) struct Checks {
    /// Rooms being asked about now.
    running: HashSet<OwnedRoomId>,
    /// When the last question about each room began.
    last: HashMap<OwnedRoomId, Instant>,
    /// Until when the homeserver asked not to be asked, after it limited a
    /// question or a list.
    limited_until: Option<Instant>,
    /// How long after a question about a room the next may start.
    pub(crate) apart: Duration,
    /// Rooms a question is asked about again and again for
    /// (`Active::settle_retrying`): one such run per room.
    retrying: HashSet<OwnedRoomId>,
    /// The turns of the questions about invitations ([`INVITATIONS_AT_ONCE`]).
    invitations: Arc<Semaphore>,
    /// What the passes left unsettled, to be asked about again.
    unsettled: Unsettled,
    #[cfg(test)]
    clock: Option<Instant>,
}

/// A run of questions about one room that asks again when one got no
/// answer; another may start once it is dropped.
struct Retrying<'a> {
    checks: &'a std::sync::Mutex<Checks>,
    room_id: OwnedRoomId,
}

impl Drop for Retrying<'_> {
    fn drop(&mut self) {
        self.checks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .retrying
            .remove(&self.room_id);
    }
}

/// A question about one room under way; the room may be asked about again
/// once it is dropped.
pub(crate) struct Slot<'a> {
    checks: &'a std::sync::Mutex<Checks>,
    room_id: OwnedRoomId,
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        self.checks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .running
            .remove(&self.room_id);
    }
}

impl Default for Checks {
    fn default() -> Self {
        Self {
            running: HashSet::new(),
            last: HashMap::new(),
            limited_until: None,
            apart: APART,
            retrying: HashSet::new(),
            invitations: Arc::new(Semaphore::new(INVITATIONS_AT_ONCE)),
            unsettled: Unsettled::default(),
            #[cfg(test)]
            clock: None,
        }
    }
}

impl Checks {
    fn now(&self) -> Instant {
        #[cfg(test)]
        if let Some(now) = self.clock {
            return now;
        }
        Instant::now()
    }

    /// Starts a question about a room: not while the account is offline or
    /// the homeserver limits these questions, nor while the room is being
    /// asked about, nor within `apart` of the last question about it unless
    /// it is `urgent` (the room is in doubt, or the account is back online).
    fn begin(&mut self, room_id: &RoomId, offline: bool, urgent: bool) -> bool {
        let now = self.now();
        if offline
            || self.limited_until.is_some_and(|until| now < until)
            || self.running.contains(room_id)
            || (!urgent
                && self
                    .last
                    .get(room_id)
                    .is_some_and(|last| now.duration_since(*last) < self.apart))
        {
            return false;
        }
        self.running.insert(room_id.to_owned());
        self.last.insert(room_id.to_owned(), now);
        true
    }

    /// Notes the delay a homeserver asked for after limiting a request, or
    /// `apart` when it named none.
    fn limited(&mut self, error: &BackendError) {
        let Some(matrix) = &error.matrix else {
            return;
        };
        if matrix.status != 429 && matrix.errcode != "M_LIMIT_EXCEEDED" {
            return;
        }
        let wait = matrix
            .retry_after_ms
            .map_or(self.apart, |ms| Duration::from_millis(ms.into()));
        let until = self.now() + wait;
        if self.limited_until.is_none_or(|known| known < until) {
            self.limited_until = Some(until);
        }
    }

    /// When the next pass starts after one that ended with `pass`, and whether
    /// it asks urgently ([`Unsettled::after`]).
    fn after(&mut self, pass: &Result<Pass>, was_urgent: bool) -> (Duration, bool) {
        let (limited_for, now) = (self.limited_for(), self.now());
        self.unsettled.after(pass, was_urgent, limited_for, now)
    }

    /// Whether the homeserver asked, for now, not to be asked.
    fn is_limited(&self) -> bool {
        self.limited_until.is_some_and(|until| self.now() < until)
    }

    /// How long the homeserver asked, from now, not to be asked.
    fn limited_for(&self) -> Duration {
        self.limited_until.map_or(Duration::ZERO, |until| {
            until.saturating_duration_since(self.now())
        })
    }
}

/// What tells that a join the homeserver names was made while this run was in
/// contact with it, and not before: what was written in the room since is
/// news then. Forgotten whenever the sync loses the homeserver.
#[derive(Default)]
pub(crate) struct Witnessed {
    /// The rooms the account was in when the homeserver was first asked:
    /// any other join came after that.
    joined_then: Option<BTreeSet<OwnedRoomId>>,
    /// When that answer came.
    answered_at: Option<Instant>,
    /// That question is under way ([`Active::witness_now`]).
    asking: bool,
}

impl Witnessed {
    /// Whether a join of the room found now was made since.
    fn join(&self, room_id: &RoomId) -> bool {
        self.joined_then
            .as_ref()
            .is_some_and(|then| !then.contains(room_id))
    }
}

/// What one pass did.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Pass {
    /// Rooms joined here that are recorded as no longer joined.
    pub marked: usize,
    /// Rooms this device did not have as joined, back to joined.
    pub restored: usize,
    /// Rooms that differ from the homeserver's list, or are in doubt, and
    /// were not settled now: one of this client's own changes of the room
    /// is on its way, the room is being asked about, or the question got no
    /// answer. They are compared again soon (`after_pass`).
    pub deferred: usize,
    /// Nothing was compared: the account is offline, or the homeserver
    /// asked not to be asked for now.
    pub held_back: bool,
}

/// What a question about a room came to.
#[derive(Debug, PartialEq)]
pub(crate) enum Settled {
    /// The homeserver's answer was recorded: the room's state before and
    /// after.
    Recorded(RoomState, RoomState),
    /// Not asked now: the account is offline, the homeserver limits these
    /// questions, the room is being asked about, or was a moment ago, or
    /// was settled since a sweep listed it.
    NotAsked,
    /// The membership changed while each question was on its way.
    KeptChanging,
}

/// Whether an error ends the pass: the homeserver asked to be left alone for
/// a while, or did not take the access token (the next pass uses the token
/// the session has by then).
fn ends_pass(error: &BackendError) -> bool {
    error
        .matrix
        .as_ref()
        .is_some_and(|m| m.status == 429 || m.status == 401 || m.errcode == "M_LIMIT_EXCEEDED")
}

/// Whether a refusal by the homeserver may mean that the account is not in
/// the room it asked about. Every test homeserver answers a request in a room
/// the account was removed from with `M_FORBIDDEN`, each in its own words. It
/// only starts a check, which asks the homeserver.
pub(crate) fn may_mean_removed(error: &BackendError) -> bool {
    error
        .matrix
        .as_ref()
        .is_some_and(|m| m.errcode == "M_FORBIDDEN")
}

/// The room a command is about, for the commands whose refusal may mean that
/// the account was removed from it.
pub(crate) fn room_of(request: &dirac_protocol::Request) -> Option<OwnedRoomId> {
    use dirac_protocol::Request as R;
    let room_id = match request {
        R::TimelinePaginate(p) => &p.room_id,
        R::TimelineFillGap(p) => &p.room_id,
        R::ThreadsMore(p) => &p.room_id,
        R::TimelineSend(p) => &p.room_id,
        R::TimelineSendAttachment(p) => &p.room_id,
        R::TimelineEdit(p) => &p.room_id,
        R::TimelineRedact(p) => &p.room_id,
        R::TimelineReact(p) => &p.room_id,
        R::TimelineRetry(p) => &p.room_id,
        R::TimelineMarkRead(p) => &p.room_id,
        R::RoomInvite(p) | R::RoomKick(p) | R::RoomBan(p) | R::RoomUnban(p) => &p.room_id,
        R::RoomSetState(p) => &p.room_id,
        R::RoomSetPinned(p) => &p.room_id,
        R::RoomGetState(p) => &p.room_id,
        R::RoomSetTyping(p) => &p.room_id,
        R::RoomPrepareToEncrypt(p) => &p.room_id,
        R::RoomMarkRead(p) => &p.room_id,
        R::RawRequest(p) => return room_in_path(&p.path),
        _ => return None,
    };
    OwnedRoomId::try_from(room_id.as_str()).ok()
}

/// The room of a client-server API path under `/rooms/{roomId}/`.
fn room_in_path(path: &str) -> Option<OwnedRoomId> {
    let mut segments = path.split('/');
    segments.find(|segment| *segment == "rooms")?;
    let encoded = segments.next()?;
    let mut bytes = Vec::with_capacity(encoded.len());
    let mut rest = encoded.as_bytes();
    while let Some((&first, tail)) = rest.split_first() {
        if first == b'%'
            && let Some(hex) = tail.get(..2)
            && let Ok(byte) = u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16)
        {
            bytes.push(byte);
            rest = &tail[2..];
        } else {
            bytes.push(first);
            rest = tail;
        }
    }
    OwnedRoomId::try_from(String::from_utf8(bytes).ok()?).ok()
}

impl Active {
    async fn joined_on_server(&self) -> Result<BTreeSet<OwnedRoomId>> {
        let answer = self
            .send_raw(Method::GET, "/_matrix/client/v3/joined_rooms", None, None)
            .await
            .inspect_err(|error| self.checks().limited(error))?;
        // One entry that is not a room ID, and the list as a whole is not
        // trusted.
        let unreadable = || BackendError::internal("the list of joined rooms could not be read");
        answer
            .get("joined_rooms")
            .and_then(Value::as_array)
            .ok_or_else(unreadable)?
            .iter()
            .map(|id| {
                id.as_str()
                    .and_then(|id| OwnedRoomId::try_from(id).ok())
                    .ok_or_else(unreadable)
            })
            .collect()
    }

    /// Notes that this client is changing, or changed, its own membership
    /// of a room, before and after the change: an odd count means that a
    /// change is on its way.
    pub(crate) fn note_membership_action(&self, room_id: &RoomId) {
        let mut actions = self
            .membership_actions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *actions.entry(room_id.to_owned()).or_default() += 1;
    }

    pub(crate) fn membership_actions(&self, room_id: &RoomId) -> u64 {
        let actions = self
            .membership_actions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        actions.get(room_id).copied().unwrap_or(0)
    }

    fn checks(&self) -> std::sync::MutexGuard<'_, Checks> {
        self.membership_checks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn witnessed(&self) -> std::sync::MutexGuard<'_, Witnessed> {
        self.witnessed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Whether a join of the room found or brought now was made in this run
    /// (`Witnessed`).
    pub(super) fn join_witnessed(&self, room_id: &RoomId) -> bool {
        self.witnessed().join(room_id)
    }

    /// Takes the homeserver's list of joined rooms as how the account stood
    /// when this run came into contact with it, unless there is one.
    fn witness(&self, joined: &BTreeSet<OwnedRoomId>) {
        if !self.offline() {
            let mut witnessed = self.witnessed();
            if witnessed.joined_then.is_none() {
                witnessed.joined_then = Some(joined.clone());
                witnessed.answered_at = Some(Instant::now());
            }
        }
    }

    /// Whether the homeserver's list of joined rooms of a moment ago
    /// ([`Self::witness`]) names the very rooms joined here now, none of
    /// them in doubt: another comparison would find nothing. A leave since
    /// comes with the sync, or shows in the room list's count
    /// (`rooms_missing`).
    fn joined_as_witnessed(&self) -> bool {
        let rooms = self.client.rooms();
        if rooms.iter().any(|room| room.membership_doubt().is_some()) {
            return false;
        }
        let here: BTreeSet<OwnedRoomId> = rooms
            .iter()
            .filter(|room| room.state() == RoomState::Joined)
            .map(|room| room.room_id().to_owned())
            .collect();
        let witnessed = self.witnessed();
        witnessed
            .answered_at
            .is_some_and(|at| at.elapsed() < 2 * SETTLE)
            && witnessed.joined_then.as_ref() == Some(&here)
    }

    /// Asks for that list ([`Self::witness`]); the next pass brings it if
    /// this fails.
    async fn witness_now(&self) {
        if self.offline() || self.checks().is_limited() {
            return;
        }
        {
            let mut witnessed = self.witnessed();
            if witnessed.joined_then.is_some() || witnessed.asking {
                return;
            }
            witnessed.asking = true;
        }
        let answer = self.joined_on_server().await;
        match answer {
            Ok(joined) => self.witness(&joined),
            Err(error) => {
                tracing::debug!(%error.message, "could not ask which rooms the account is in");
            }
        }
        self.witnessed().asking = false;
    }

    /// Whether the sync has lost the homeserver.
    fn offline(&self) -> bool {
        matches!(self.sync.state().get(), SyncState::Offline)
    }

    /// Starts a question about a room, if one may start now
    /// (`Checks::begin`): a room in doubt, or one asked about because the
    /// account is back online or the room list's count says that rooms are
    /// missing (`urgent`), whatever the last question was.
    fn begin_check(&self, room: &Room, urgent: bool) -> Option<Slot<'_>> {
        let offline = self.offline();
        let urgent = urgent || room.membership_doubt().is_some();
        self.checks()
            .begin(room.room_id(), offline, urgent)
            .then(|| Slot {
                checks: &self.membership_checks,
                room_id: room.room_id().to_owned(),
            })
    }

    /// Asks the homeserver what the account's membership of `room` is now,
    /// and records the answer as the truth: the room's state, the account's
    /// own member event or the invitation it came with, and the end of any
    /// doubt about it. Asks again when the sync or this client (a join, a
    /// leave, a forget) changed the membership while the question was on its
    /// way, up to [`ASKS`] times. Asks nothing when a question may not start
    /// (`Checks::begin`).
    pub(crate) async fn settle_membership(self: &Arc<Self>, room: &Room) -> Result<Settled> {
        self.settle(room, false, false).await
    }

    /// [`Self::settle_membership`], for a room `swept` at startup or when the
    /// account comes back online, or one a pass asks about `urgent`ly because
    /// the room list's count says that rooms are missing: a question asked a
    /// moment ago does not hold it back.
    async fn settle(self: &Arc<Self>, room: &Room, swept: bool, urgent: bool) -> Result<Settled> {
        let room_id = room.room_id();
        let Some(_slot) = self.begin_check(room, swept || urgent) else {
            tracing::debug!(room = %room_id, "not asking about the room's membership now");
            return Ok(Settled::NotAsked);
        };
        // A room swept as an invitation may have been settled since by
        // another question, which ends before this one may start: it is not
        // asked about again.
        if swept && room.membership_doubt().is_none() && room.state() != RoomState::Invited {
            tracing::debug!(room = %room_id, "the swept room was settled since");
            return Ok(Settled::NotAsked);
        }
        for _ in 0..ASKS {
            if self.tasks.is_stopped() {
                return Ok(Settled::NotAsked);
            }
            let ticket = self.client.own_membership_ticket();
            let actions = self.membership_actions(room_id);
            let before = room.state();
            let said = self
                .client
                .ask_own_membership(room_id)
                .await
                .context("asking about the room's membership")
                .inspect_err(|error| self.checks().limited(error))?;
            let after = said.state();
            // Nothing is recorded once the account stopped, whatever started
            // the question (a command outlives the account's tasks), and the
            // account stopping waits for a recording under way, through the
            // last write that follows it.
            let _writing = self.membership_writes.read().await;
            let recorded = room
                .settle_own_membership(ticket, said, || {
                    !self.tasks.is_stopped() && self.membership_actions(room_id) == actions
                })
                .await
                .context("recording the room's membership")?;
            if !recorded {
                continue;
            }
            self.member_fetches.stored(room_id);
            if before != after {
                tracing::info!(room = %room_id, ?before, ?after, "recorded the account's membership");
                self.search_membership_recorded(room_id.as_str(), after == RoomState::Joined)
                    .await;
                #[cfg(not(target_family = "wasm"))]
                if matches!(after, RoomState::Left | RoomState::Banned) {
                    self.prefetch_left(room_id).await;
                }
                if after == RoomState::Joined {
                    self.member_fetches.joined_anew(room_id);
                    self.members_told.forget(room_id);
                    self.ensure_own_membership(room).await;
                    self.resend_after_restore(room).await;
                    // Made where no sync told of it, nor of what came then.
                    let witnessed = self.join_witnessed(room_id);
                    self.read_after_join(room_id, super::joined::Join::Found { witnessed });
                }
            }
            return Ok(Settled::Recorded(before, after));
        }
        tracing::debug!(room = %room_id, "the membership kept changing while it was asked about");
        Ok(Settled::KeptChanging)
    }

    /// Sends again what the room's queue gave up on while this device had the
    /// room as not joined: a send first checks that the room is joined, and a
    /// failed check stops the request for good, and every request queued in
    /// the room after it. Requests stopped for any other reason stay so.
    async fn resend_after_restore(&self, room: &Room) {
        let echoes = match room.send_queue().subscribe().await {
            Ok((echoes, _)) => echoes,
            Err(error) => {
                tracing::debug!(room = %room.room_id(), %error, "could not read the room's queue");
                return;
            }
        };
        for echo in echoes {
            if let LocalEchoContent::Event {
                send_handle,
                send_error: Some(QueueWedgeError::GenericApiError { msg }),
                ..
            } = echo.content
                && msg.starts_with("wrong room state")
                && let Err(error) = send_handle.unwedge().await
            {
                tracing::debug!(room = %room.room_id(), %error, "could not send a stopped message again");
            }
        }
    }

    /// Compares this device's rooms with the homeserver's list of joined
    /// rooms, and settles each room that differs: a room joined here and
    /// missing from the list, and one left, banned, invited or knocking here
    /// and on it. Rooms in doubt are settled too, whatever the list says.
    ///
    /// Ends early, with the error, when the homeserver limits it, does not
    /// take the access token, or the list cannot be had or read; what it
    /// recorded until then stays. Does nothing while the account is offline
    /// or the homeserver limits these questions, and leaves out a room that
    /// is being asked about or was a moment ago (`Checks::begin`). Asks
    /// nothing when the list of a moment ago settles it
    /// ([`Self::joined_as_witnessed`]).
    pub(crate) async fn reconcile_joined_rooms(self: &Arc<Self>) -> Result<Pass> {
        if self.joined_as_witnessed() {
            return Ok(Pass::default());
        }
        self.compare_joined_rooms(false).await
    }

    /// [`Self::reconcile_joined_rooms`], asking about each room that differs
    /// even if it was asked about a moment ago when `urgent`.
    async fn compare_joined_rooms(self: &Arc<Self>, urgent: bool) -> Result<Pass> {
        if self.offline() || self.checks().is_limited() {
            return Ok(Pass {
                held_back: true,
                ..Pass::default()
            });
        }
        // This device's rooms first: a room joined after the homeserver
        // answered would otherwise look stale. Settling checks again, under
        // the sync's lock, that nothing changed meanwhile.
        let rooms: Vec<(Room, RoomState)> = self
            .client
            .rooms()
            .into_iter()
            .map(|room| {
                let state = room.state();
                (room, state)
            })
            .collect();

        let server = self.joined_on_server().await?;
        self.witness(&server);
        let mut pass = Pass::default();
        let mut unsettled = HashSet::new();
        for (room, state) in &rooms {
            let room_id = room.room_id();
            let listed = server.contains(room_id);
            let differs = if *state == RoomState::Joined {
                !listed
            } else {
                listed
            };
            if !differs && room.membership_doubt().is_none() {
                continue;
            }
            // Asked about in vain before, and not to be asked about yet.
            let waits = {
                let checks = self.checks();
                checks.unsettled.waits(room_id, checks.now())
            };
            if waits {
                pass.deferred += 1;
                unsettled.insert(room_id);
                continue;
            }
            // A join, leave or forget of this client's is on its way: its
            // answer settles the room, and the list may predate it.
            let settled = if self.membership_actions(room_id) % 2 == 1 {
                tracing::debug!(room = %room_id, "leaving a room this client is changing to its answer, for now");
                false
            } else {
                match self.settle(room, false, urgent).await {
                    Ok(Settled::Recorded(before, after)) => {
                        if before != after {
                            pass.marked += usize::from(before == RoomState::Joined);
                            pass.restored += usize::from(after == RoomState::Joined);
                        }
                        true
                    }
                    // Being asked about, by the UI or a refused command, or the
                    // membership kept changing: compared again soon, as the
                    // answer under way may predate what made the room differ.
                    Ok(Settled::NotAsked | Settled::KeptChanging) => false,
                    Err(error) if ends_pass(&error) => return Err(error),
                    Err(error) => {
                        tracing::warn!(room = %room_id, %error.message, "could not settle the room's membership");
                        false
                    }
                }
            };
            if !settled {
                pass.deferred += 1;
                unsettled.insert(room_id);
                let mut checks = self.checks();
                let now = checks.now();
                checks.unsettled.left(room_id, now);
            }
        }
        (self.checks().unsettled.rooms).retain(|room_id, _| unsettled.contains(&**room_id));
        self.bring_in(&server).await;
        Ok(pass)
    }

    /// Asks in the sync for the rooms of `server`, the homeserver's list of
    /// joined rooms, that this device has never heard of; once the room list
    /// is there as a whole, as the rest of it may still come. Reads where
    /// each ends once it came, for a call rung there meanwhile.
    async fn bring_in(self: &Arc<Self>, server: &BTreeSet<OwnedRoomId>) {
        let unknown = |room_id: &OwnedRoomId| self.client.get_room(room_id).is_none();
        if !server.iter().any(unknown) {
            return;
        }
        let service = self.sync.room_list_service();
        let whole = service.wait_until_all_rooms_fully_loaded();
        if matrix_sdk::timeout::timeout(whole, ARRIVAL_STEP)
            .await
            .is_err()
        {
            return;
        }
        for room_id in self.to_bring_in(server.iter().filter(|room_id| unknown(room_id))) {
            tracing::info!(room = %room_id, "asking the sync for a room it never sent");
            let active = self.clone();
            self.keep(matrix_sdk::executor::spawn(async move {
                let _slot = Slot {
                    checks: &active.membership_checks,
                    room_id: room_id.clone(),
                };
                for _ in 0..ARRIVAL_STEPS {
                    let here = active.client.get_room(&room_id);
                    if here.is_some_and(|room| room.state() == RoomState::Joined) {
                        let witnessed = active.join_witnessed(&room_id);
                        active.read_after_join(&room_id, super::joined::Join::Found { witnessed });
                        return;
                    }
                    active
                        .sync
                        .room_list_service()
                        .add_room_subscriptions(&[&room_id]);
                    sleep(ARRIVAL_STEP).await;
                }
                tracing::debug!(room = %room_id, "the sync did not send the room");
            }));
        }
    }

    /// Which of the `unknown` rooms a pass asks for, marked as asked for. Those
    /// never asked for come first, then the ones asked for longest ago: rooms
    /// the sync never sends do not keep the others from their turn.
    fn to_bring_in<'a>(&self, unknown: impl Iterator<Item = &'a OwnedRoomId>) -> Vec<OwnedRoomId> {
        let offline = self.offline();
        let mut rooms: Vec<OwnedRoomId> = unknown
            // Not one this client is leaving or forgetting.
            .filter(|room_id| self.membership_actions(room_id).is_multiple_of(2))
            .cloned()
            .collect();
        let mut checks = self.checks();
        rooms.sort_by_key(|room_id| checks.last.get(room_id).copied());
        rooms.retain({
            let mut asked = 0;
            move |room_id| {
                let asks = asked < BROUGHT_IN && checks.begin(room_id, offline, false);
                asked += usize::from(asks);
                asks
            }
        });
        rooms
    }

    /// Asks about one room, when the UI asks for the room on screen or the
    /// homeserver refused something the account did there, and records the
    /// answer. Asks nothing when a question may not start (`Checks::begin`).
    /// Returns whether the room's membership changed.
    pub(crate) async fn check_room(self: &Arc<Self>, room_id: &RoomId) -> Result<bool> {
        let Some(room) = self.client.get_room(room_id) else {
            return Ok(false);
        };
        Ok(matches!(
            self.settle_membership(&room).await?,
            Settled::Recorded(before, after) if before != after
        ))
    }

    /// Checks one room in the background, after the homeserver refused
    /// something the account did in it in a way that may mean the account is
    /// no longer in it, as `check_room` does: the homeserver refuses the
    /// account what it may not do too, so this asks at most once per
    /// `Checks::apart` for a room.
    pub(crate) fn check_in_background(self: &Arc<Self>, room_id: &RoomId) {
        let active = self.clone();
        let room_id = room_id.to_owned();
        // Kept with the account's tasks, so that it ends with the session:
        // an answer after that is not recorded.
        self.keep(matrix_sdk::executor::spawn(async move {
            if let Err(error) = active.check_room(&room_id).await {
                tracing::debug!(room = %room_id, %error.message, "could not check the room's membership");
            }
        }));
    }

    /// Settles a room in doubt, asking again a few times when the question
    /// got no answer; after the last, the room waits for the account to come
    /// back online, or for the next comparison.
    async fn settle_doubt(self: &Arc<Self>, room: &Room) {
        self.settle_retrying(room, false, |room| room.membership_doubt().is_some())
            .await;
    }

    /// Asks about `room` while `open` says it needs it, again after a
    /// question that got no answer (an error, a limit, the account offline),
    /// at most `DOUBT_RETRIES` more times. One such run per room: another
    /// that would start meanwhile does nothing, as this one asks again.
    async fn settle_retrying(
        self: &Arc<Self>,
        room: &Room,
        swept: bool,
        open: impl Fn(&Room) -> bool,
    ) {
        if !self.checks().retrying.insert(room.room_id().to_owned()) {
            return;
        }
        let _retrying = Retrying {
            checks: &self.membership_checks,
            room_id: room.room_id().to_owned(),
        };
        let mut waits = DOUBT_RETRIES.iter();
        while open(room) {
            let turn = match swept {
                true => self.invitation_turn(room).await,
                false => None,
            };
            // Settled while it waited.
            if !open(room) {
                return;
            }
            match self.settle(room, swept, false).await {
                Ok(Settled::Recorded(..)) => return,
                Ok(_) => {}
                Err(error) => {
                    tracing::debug!(room = %room.room_id(), %error.message, "could not settle the room's membership");
                }
            }
            let Some(wait) = waits.next() else {
                return;
            };
            drop(turn);
            sleep(*wait).await;
        }
    }

    /// Waits for a question about the invitation to `room` to have its turn
    /// ([`INVITATIONS_AT_ONCE`]), held for as long as what this returns. None
    /// is needed once the room is in doubt: that is asked about at once.
    async fn invitation_turn(&self, room: &Room) -> Option<OwnedSemaphorePermit> {
        let turns = self.checks().invitations.clone();
        let mut info = room.subscribe_info();
        let in_doubt = async {
            while room.membership_doubt().is_none() {
                if info.next().await.is_none() {
                    std::future::pending::<()>().await;
                }
            }
        };
        tokio::select! {
            biased;
            () = in_doubt => None,
            turn = turns.acquire_owned() => turn.ok(),
        }
    }

    /// Asks about every room in doubt, and every invitation: one may be a late
    /// sync response put over a join before rooms in doubt were kept. Each
    /// room on its own, so that one slow answer holds up no other room in
    /// doubt, and the invitations a few at a time ([`INVITATIONS_AT_ONCE`]);
    /// each kept with the account's tasks, so that none outlives the session
    /// to record an answer after it ended.
    fn sweep_memberships(self: &Arc<Self>) {
        let rooms = self.client.rooms();
        tracing::debug!(
            rooms = rooms.len(),
            in_doubt = rooms
                .iter()
                .filter(|room| room.membership_doubt().is_some())
                .count(),
            "asking about rooms in doubt and invitations"
        );
        for room in rooms {
            let active = self.clone();
            if room.membership_doubt().is_some() {
                self.keep(matrix_sdk::executor::spawn(async move {
                    active.settle_doubt(&room).await
                }));
            } else if room.state() == RoomState::Invited {
                self.keep(matrix_sdk::executor::spawn(async move {
                    active.settle_invitation(&room).await
                }));
            }
        }
    }

    /// Asks whether the invitation to `room` still stands, again when the
    /// question gets no answer: nothing else asks about an invitation the
    /// homeserver does not list as joined. A doubt that comes meanwhile is
    /// this run's too.
    async fn settle_invitation(self: &Arc<Self>, room: &Room) {
        self.settle_retrying(room, true, |room| {
            room.state() == RoomState::Invited || room.membership_doubt().is_some()
        })
        .await;
    }

    /// Asks about each of `rooms` that the sync brought as an invitation, a
    /// moment later ([`INVITED`]). `asked` holds the rooms asked about while
    /// they are invitations: the sync may bring one again and again.
    fn ask_about_invitations<'a>(
        self: &Arc<Self>,
        rooms: impl Iterator<Item = &'a OwnedRoomId>,
        asked: &mut HashSet<OwnedRoomId>,
    ) {
        let invitation = |room_id: &RoomId| {
            self.client
                .get_room(room_id)
                .filter(|room| room.state() == RoomState::Invited)
        };
        asked.retain(|room_id| invitation(room_id).is_some());
        for room_id in rooms {
            let Some(room) = invitation(room_id) else {
                continue;
            };
            if !asked.insert(room_id.clone()) {
                continue;
            }
            let active = self.clone();
            self.keep(matrix_sdk::executor::spawn(async move {
                sleep(INVITED).await;
                active.settle_invitation(&room).await
            }));
        }
    }
}

/// Whether the sync is back online: running after being offline.
fn back_online(offline: &mut bool, state: &SyncState) -> bool {
    match state {
        SyncState::Offline => {
            *offline = true;
            false
        }
        SyncState::Running => std::mem::replace(offline, false),
        _ => false,
    }
}

/// Whether the homeserver answers the syncs again after it did not for so
/// long that the user was told. Refusals never take the sync offline, and
/// what happened meanwhile may be missing just the same.
fn answered_again(unanswered: &mut bool, reach: Reach) -> bool {
    match reach {
        Reach::Busy | Reach::Lost => {
            *unanswered = true;
            false
        }
        Reach::Well => std::mem::take(unanswered),
        Reach::Troubled => false,
    }
}

/// Whether the room list's count of rooms says that the homeserver no longer
/// has the account in a room this device has it in: the count fell, or is
/// below the rooms this device has as joined, invited or knocking. The
/// homeserver counts those same rooms; one it stopped counting may have been
/// left without a word, as Continuwuity does after a kick or a ban.
fn rooms_missing(active: &Active, count: Option<u32>, before: Option<u32>) -> bool {
    let Some(count) = count else {
        return false;
    };
    if before.is_some_and(|before| count < before) {
        return true;
    }
    usize::try_from(count).is_ok_and(|count| count < counted_here(active))
}

/// Whether the room list's count rose above the rooms this device has: the
/// homeserver may have a room it sent nothing about.
fn rooms_unheard_of(active: &Active, count: Option<u32>, before: Option<u32>) -> bool {
    count.is_some_and(|count| {
        before.is_some_and(|before| before < count)
            && usize::try_from(count).is_ok_and(|count| count > counted_here(active))
    })
}

/// How many rooms this device has that the homeserver counts.
fn counted_here(active: &Active) -> usize {
    active
        .client
        .rooms()
        .iter()
        .filter(|room| {
            matches!(
                room.state(),
                RoomState::Joined | RoomState::Invited | RoomState::Knocked
            )
        })
        .count()
}

/// When the next pass starts after one that ended with `pass`, and whether it
/// asks urgently. Work a pass could not finish is never dropped: rooms it
/// left unsettled (`Pass::deferred`), and an urgent pass that could not
/// compare (`Pass::held_back`) or was ended by the homeserver, are compared
/// again `DEFERRED` later, urgently, or once the homeserver's limit is over
/// (`limited_for`), and later each time they stay so ([`Unsettled`]).
/// Otherwise the next pass is the ordinary one, `INTERVAL` on, or later if
/// the homeserver asked for longer.
fn after_pass(pass: &Result<Pass>, was_urgent: bool, limited_for: Duration) -> (Duration, bool) {
    let soon = DEFERRED.max(limited_for);
    match pass {
        Ok(pass) if pass.deferred > 0 || (was_urgent && pass.held_back) => (soon, true),
        Ok(_) => (INTERVAL, false),
        Err(error) => {
            let asked = error
                .matrix
                .as_ref()
                .and_then(|m| m.retry_after_ms)
                .unwrap_or(0);
            let asked = Duration::from_millis(asked.into());
            if was_urgent {
                (soon.max(asked), true)
            } else {
                (INTERVAL.max(asked), false)
            }
        }
    }
}

/// What the passes left unsettled. Each room waits twice as long every time it
/// stays so, up to `INTERVAL`, and so does the list of rooms: a homeserver that
/// never answers a question about a room, or gives no list, is not asked every
/// few seconds for as long as the app runs. Each room has its own wait: one
/// that never settles holds up no other.
#[derive(Default)]
struct Unsettled {
    /// How many times in a row there was no list.
    lists: u32,
    /// How many times in a row each room stayed unsettled, and when it is to
    /// be asked about again.
    rooms: HashMap<OwnedRoomId, (u32, Instant)>,
}

impl Unsettled {
    /// How long to wait after so many tries in vain.
    fn longer(times: u32) -> Duration {
        DEFERRED.saturating_mul(1 << times.min(16)).min(INTERVAL)
    }

    /// Whether the room is not to be asked about yet.
    fn waits(&self, room_id: &RoomId, now: Instant) -> bool {
        self.rooms.get(room_id).is_some_and(|(_, due)| now < *due)
    }

    /// The room was not settled now.
    fn left(&mut self, room_id: &RoomId, now: Instant) {
        let (times, due) = self.rooms.entry(room_id.to_owned()).or_insert((0, now));
        *due = now + Self::longer(*times);
        *times += 1;
    }

    /// [`after_pass`], by how the passes before it went.
    fn after(
        &mut self,
        pass: &Result<Pass>,
        was_urgent: bool,
        limited_for: Duration,
        now: Instant,
    ) -> (Duration, bool) {
        let (wait, again) = after_pass(pass, was_urgent, limited_for);
        if !again {
            self.lists = 0;
            return (wait, again);
        }
        match pass {
            // Nothing was asked: the next pass is as soon as it can be.
            Ok(pass) if pass.held_back => (wait, again),
            // As soon as the first of the rooms is to be asked about.
            Ok(_) => {
                self.lists = 0;
                let due = self.rooms.values().map(|(_, due)| *due).min();
                let wait = due.map_or(DEFERRED, |due| due.saturating_duration_since(now));
                (wait.max(limited_for), again)
            }
            Err(_) => {
                self.lists += 1;
                (wait.max(Self::longer(self.lists - 1)), again)
            }
        }
    }

    /// Something changed: what was left unsettled may have an answer now.
    fn look_anew(&mut self) {
        *self = Self::default();
    }
}

/// Compares this device's rooms with the homeserver's list of joined rooms
/// (`Active::reconcile_joined_rooms`): `SETTLE` after the room list loads,
/// then every `INTERVAL`, `SETTLE` after the sync comes back online or is
/// answered again after a long trouble, and
/// `NUDGE` after the room list's count of rooms says that rooms are missing
/// (`rooms_missing`), then asking about each room that differs even if it
/// was asked about a moment ago. A pass right after the account came into
/// contact goes by the list it asked for then, if that is how it stands here
/// (`Active::joined_as_witnessed`).
pub(super) async fn reconcile_task(active: Arc<Active>) {
    let mut states = active.sync.state();
    let mut offline = matches!(states.get(), SyncState::Offline);
    let mut reaches = active.reach.subscribe();
    let mut unanswered = false;
    let mut loading = active.room_list.loading_state();
    let mut count = loop {
        if let RoomListLoadingState::Loaded {
            maximum_number_of_rooms,
        } = loading.get()
        {
            break maximum_number_of_rooms;
        }
        if loading.next().await.is_none() {
            return;
        }
    };
    // For someone who uses the app: a sync that runs briefly in the
    // background brings what is new and asks for nothing more.
    active.until_in_front().await;
    if let RoomListLoadingState::Loaded {
        maximum_number_of_rooms,
    } = loading.get()
    {
        count = maximum_number_of_rooms;
    }
    active.witness_now().await;
    let mut urgent = rooms_missing(&active, count, None);
    let mut next = Instant::now() + if urgent { NUDGE } else { SETTLE };
    loop {
        let wait = next.saturating_duration_since(Instant::now());
        tokio::select! {
            () = sleep(wait) => {
                let was_urgent = std::mem::take(&mut urgent);
                let pass = if was_urgent {
                    active.compare_joined_rooms(true).await
                } else {
                    active.reconcile_joined_rooms().await
                };
                match &pass {
                    Ok(pass) if *pass != Pass::default() => {
                        tracing::info!(?pass, "compared joined rooms with the homeserver");
                    }
                    Ok(_) => {}
                    Err(error) => {
                        tracing::debug!(%error.message, "could not compare joined rooms with the homeserver");
                    }
                }
                let (wait, again) = active.checks().after(&pass, was_urgent);
                urgent = again;
                next = Instant::now() + wait;
            }
            state = loading.next() => {
                let Some(state) = state else {
                    return;
                };
                let RoomListLoadingState::Loaded { maximum_number_of_rooms } = state else {
                    continue;
                };
                let before = std::mem::replace(&mut count, maximum_number_of_rooms);
                if rooms_missing(&active, count, before) {
                    tracing::debug!(?before, ?count, "the room list's count says that rooms are missing");
                    urgent = true;
                    active.checks().unsettled.look_anew();
                    // A homeserver that limited the last pass asked to be
                    // left alone until then: the pass waits that long.
                    let limited_for = active.checks().limited_for();
                    next = next.min(Instant::now() + NUDGE.max(limited_for));
                } else if rooms_unheard_of(&active, count, before) {
                    tracing::debug!(?before, ?count, "the room list counts a room that did not come");
                    let limited_for = active.checks().limited_for();
                    next = next.min(Instant::now() + UNHEARD.max(limited_for));
                }
            }
            state = states.next() => {
                let Some(state) = state else {
                    return;
                };
                if back_online(&mut offline, &state) {
                    active.checks().unsettled.look_anew();
                    let limited_for = active.checks().limited_for();
                    next = next.min(Instant::now() + SETTLE.max(limited_for));
                }
            }
            reach = reaches.next() => {
                let Some(reach) = reach else {
                    return;
                };
                if answered_again(&mut unanswered, reach) {
                    active.checks().unsettled.look_anew();
                    let limited_for = active.checks().limited_for();
                    next = next.min(Instant::now() + SETTLE.max(limited_for));
                }
            }
        }
    }
}

/// Settles every room whose membership comes to be in doubt, as soon as it
/// does; at startup, and when the account comes back online, every room in
/// doubt and every invitation (`Active::sweep_memberships`); and every
/// invitation the sync brings, a moment after it did.
pub(super) async fn doubt_task(active: Arc<Active>) {
    let mut updates = active.client.room_info_notable_update_receiver();
    let mut synced = active.client.subscribe_to_all_room_updates_shared();
    let mut asked = HashSet::new();
    let mut states = active.sync.state();
    let mut offline = matches!(states.get(), SyncState::Offline);
    active.sweep_memberships();
    loop {
        tokio::select! {
            update = updates.recv() => match update {
                Ok(update)
                    if update
                        .reasons
                        .contains(RoomInfoNotableUpdateReasons::MEMBERSHIP_DOUBT) =>
                {
                    if let Some(room) = active.client.get_room(&update.room_id)
                        && room.membership_doubt().is_some()
                    {
                        let settling = active.clone();
                        active.keep(matrix_sdk::executor::spawn(async move {
                            settling.settle_doubt(&room).await
                        }));
                    }
                }
                Ok(_) => {}
                // Missed updates: every room in doubt now.
                Err(RecvError::Lagged(_)) => active.sweep_memberships(),
                Err(RecvError::Closed) => return,
            },
            update = synced.recv() => match update {
                Ok(update) => active.ask_about_invitations(update.invited.keys(), &mut asked),
                Err(RecvError::Lagged(_)) => active.sweep_memberships(),
                Err(RecvError::Closed) => return,
            },
            state = states.next() => match state {
                Some(state) => {
                    if matches!(state, SyncState::Offline) {
                        active.witnessed().joined_then = None;
                    }
                    if back_online(&mut offline, &state) {
                        active.sweep_memberships();
                        let joined = active.clone();
                        active.keep(matrix_sdk::executor::spawn(async move {
                            joined.witness_now().await
                        }));
                    }
                }
                None => return,
            },
        }
    }
}

impl Active {
    /// Whether the room knows the account as joined. A member event that
    /// says another membership is stale: an invitation the homeserver's
    /// answer did not replace, say.
    async fn own_membership_known(&self, room: &Room) -> bool {
        joined_known(room, &self.user_id).await
    }

    /// Asks for the account's own member event in a room that does not know it.
    async fn ensure_own_membership(&self, room: &Room) {
        self.load_member(room, &self.user_id, MembersFor::ItsOwn)
            .await;
    }

    /// [`Self::ensure_own_membership`], unless the room is in doubt or being
    /// asked about: that question reads the same event, and keeps it.
    async fn complete_own_membership(&self, room: &Room) {
        let in_question =
            room.membership_doubt().is_some() || self.checks().running.contains(room.room_id());
        if !in_question {
            self.ensure_own_membership(room).await;
        }
    }
}

/// Whether the room's stored members have `user` as joined.
pub(super) async fn joined_known(room: &Room, user: &UserId) -> bool {
    matches!(
        room.get_member_no_sync(user).await,
        Ok(Some(member)) if *member.membership() == matrix_sdk::ruma::events::room::member::MembershipState::Join
    )
}

/// Makes sure every joined room knows the account's own membership.
///
/// The SDK works out what to notify about from the push rules, and those
/// read the account's display name in the room. A homeserver that does not
/// send member state with the sync leaves it unknown, and such a room would
/// never notify. Asking for that one event fills it in, once: it is stored.
pub(super) async fn own_membership_task(active: Arc<Active>) {
    let mut loading = active.room_list.loading_state();
    while !matches!(loading.get(), RoomListLoadingState::Loaded { .. }) {
        if loading.next().await.is_none() {
            return;
        }
    }

    let mut updates = active.client.subscribe_to_all_room_updates_shared();
    loop {
        // Every room first, and again after falling behind the updates; a
        // request each, so not while the user writes or sends.
        for room in active.client.joined_rooms() {
            // Only a room that lacks it waits for a pause.
            if active.own_membership_known(&room).await {
                continue;
            }
            active.after_foreground().await;
            active.complete_own_membership(&room).await;
        }
        loop {
            match updates.recv().await {
                Ok(updates) => {
                    for room_id in updates.joined.keys() {
                        if let Some(room) = active.client.get_room(room_id) {
                            active.complete_own_membership(&room).await;
                        }
                    }
                }
                Err(RecvError::Lagged(_)) => break,
                Err(RecvError::Closed) => return,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{
        path::PathBuf,
        sync::{
            Condvar, Mutex,
            atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst},
        },
    };

    use dirac_protocol::{
        RawRequestParams,
        rooms::{JoinParams, RoomParams, TypingParams},
        search::PickRoomParams,
    };
    use matrix_sdk::ruma::{
        api::client::sync::sync_events::msc4186 as http,
        events::{
            AnySyncStateEvent,
            room::{member::MembershipState, message::RoomMessageEventContent},
        },
        serde::Raw,
    };
    use matrix_sdk_base::{MembershipDoubt, RequestedRequiredStates, ServerMembership};
    use serde_json::json;

    use super::*;
    use crate::account::{
        auth::tests::{restarted, signed_in},
        fake::{Log, Received},
    };

    const HALL: &str = "!hall:example.org";
    const YARD: &str = "!yard:example.org";
    const OLD: &str = "!old:example.org";
    const ME: &str = "@me:example.org";

    /// The short name of a test room in a request path or query.
    fn name_in(target: &str) -> Option<&'static str> {
        ["hall", "yard", "old"].into_iter().find(|name| {
            target.contains(&format!("%21{name}%3A")) || target.contains(&format!("!{name}:"))
        })
    }

    fn member(membership: &str, event_id: &str) -> Value {
        json!({
            "type": "m.room.member",
            "state_key": ME,
            "sender": "@boss:example.org",
            "event_id": event_id,
            "origin_server_ts": 5,
            "content": { "membership": membership, "reason": "spam" },
        })
    }

    /// The homeserver's answer to the question about a room, written as a
    /// classic `/sync` of that room alone would say it; the fake homeserver
    /// gives it as the requests of the question say it now
    /// (`member_read`, `subscription`).
    fn answer(rooms: Value) -> (u16, Value) {
        (200, json!({ "next_batch": "s1", "rooms": rooms }))
    }

    fn joined(room: &str, event_id: &str) -> (u16, Value) {
        answer(json!({ "join": { room: { "state": { "events": [member("join", event_id)] } } } }))
    }

    fn left(room: &str, membership: &str, event_id: &str) -> (u16, Value) {
        answer(json!({ "leave": { room: {
            "timeline": { "events": [member(membership, event_id)] },
        } } }))
    }

    fn invited(room: &str) -> (u16, Value) {
        answer(json!({ "invite": { room: { "invite_state": { "events": [{
            "type": "m.room.member",
            "sender": "@frank:example.org",
            "state_key": ME,
            "content": { "membership": "invite" },
        }] } } } }))
    }

    /// No membership at all: never in the room, or forgot it.
    fn nothing() -> (u16, Value) {
        answer(json!({}))
    }

    /// The account's own member event in a list of events, the last one.
    fn own_event_in(events: &[&Value]) -> Option<Value> {
        events
            .iter()
            .flat_map(|events| events.as_array().into_iter().flatten())
            .rev()
            .find(|event| event["type"] == "m.room.member" && event["state_key"] == ME)
            .cloned()
    }

    /// The answer to the read of the account's own member event, for an
    /// `answer`: the event of a joined room, and for any other room what
    /// Continuwuity says, that it is not shown. A refusal stays a refusal.
    fn member_read(said: &(u16, Value), room: &str) -> (u16, Value) {
        if said.0 != 200 {
            return said.clone();
        }
        let joined = &said.1["rooms"]["join"][room];
        own_event_in(&[&joined["state"]["events"], &joined["timeline"]["events"]])
            .map(|event| (200, event))
            .unwrap_or_else(|| {
                (
                    404,
                    json!({ "errcode": "M_NOT_FOUND", "error": "You don't have permission to view the room state." }),
                )
            })
    }

    /// The answer to the sliding sync of one room, for an `answer`, as
    /// Synapse gives it: the room with its current state (the account's own
    /// latest member event among it) and timeline, or its stripped state, or
    /// nothing for a room the account has no membership of. A refusal stays
    /// a refusal.
    fn subscription(said: &(u16, Value), room: &str) -> (u16, Value) {
        if said.0 != 200 {
            return said.clone();
        }
        let rooms = &said.1["rooms"];
        let with_state = |section: &Value| {
            let state = &section["state"]["events"];
            let timeline = &section["timeline"]["events"];
            let mut required: Vec<Value> = state
                .as_array()
                .into_iter()
                .flatten()
                .filter(|event| !(event["type"] == "m.room.member" && event["state_key"] == ME))
                .cloned()
                .collect();
            required.extend(own_event_in(&[state, timeline]));
            json!({
                "required_state": required,
                "timeline": timeline.as_array().cloned().unwrap_or_default(),
            })
        };
        let served = if let Some(joined) = rooms["join"].get(room) {
            Some(with_state(joined))
        } else if let Some(invited) = rooms["invite"].get(room) {
            Some(json!({ "invite_state": invited["invite_state"]["events"] }))
        } else if let Some(knocked) = rooms["knock"].get(room) {
            Some(json!({ "invite_state": knocked["knock_state"]["events"] }))
        } else {
            rooms["leave"].get(room).map(with_state)
        };
        let rooms = served.map_or_else(|| json!({}), |served| json!({ room: served }));
        (200, json!({ "pos": "q1", "rooms": rooms }))
    }

    /// The connection of the sliding sync that asks about one room.
    const QUESTION: &str = "chat.dirac.membership";

    fn listing(rooms: &[&str]) -> (u16, Value) {
        (200, json!({ "joined_rooms": rooms }))
    }

    /// Holds a request on the fake homeserver until the test lets it go.
    #[derive(Default)]
    struct Gate {
        reached: AtomicBool,
        open: Mutex<bool>,
        opened: Condvar,
    }

    impl Gate {
        fn hold(&self) {
            self.reached.store(true, SeqCst);
            let open = self.open.lock().unwrap();
            let _ = self
                .opened
                .wait_timeout_while(open, Duration::from_secs(10), |open| !*open)
                .unwrap();
        }

        async fn reached(&self) {
            for _ in 0..400 {
                if self.reached.load(SeqCst) {
                    return;
                }
                sleep(Duration::from_millis(25)).await;
            }
            panic!("the request never came");
        }

        fn open(&self) {
            *self.open.lock().unwrap() = true;
            self.opened.notify_all();
        }
    }

    /// The requests the client sends on its own whatever this module does:
    /// the sliding sync, the query for other devices' keys (a read sent as
    /// POST), and the upload of this device's own keys after signing in.
    fn upkeep(method: &str, path: &str) -> bool {
        method == "POST"
            && matches!(
                path,
                "/_matrix/client/unstable/org.matrix.simplified_msc3575/sync"
                    | "/_matrix/client/v3/keys/query"
                    | "/_matrix/client/v3/keys/upload"
            )
    }

    /// Whether a sync request asks about no room at all: the search of the
    /// account's data for emoji journals, which is no question about a room.
    fn about_no_room(target: &str) -> bool {
        let Some((_, query)) = target.split_once('?') else {
            return false;
        };
        url::form_urlencoded::parse(query.as_bytes()).any(|(key, value)| {
            key == "filter"
                && serde_json::from_str::<Value>(&value)
                    .is_ok_and(|filter| filter["room"]["rooms"] == json!([]))
        })
    }

    struct Fixture {
        account: crate::AccountBackend,
        active: Arc<Active>,
        dir: PathBuf,
        log: Log,
    }

    impl Fixture {
        fn room(&self, id: &str) -> Room {
            self.active
                .client
                .get_room(&RoomId::parse(id).unwrap())
                .unwrap()
        }

        /// What the account asked since the setup: "joined_rooms", "ask
        /// <room>" for a question about its membership of a room (its first
        /// request, the read of its own member event), "classic sync <room>"
        /// for a classic sync about a room, which nothing may send, and every
        /// request but a read, the sliding syncs, a key query or the search
        /// for emoji journals, as it was sent.
        fn asked(&self) -> Vec<String> {
            self.log
                .lock()
                .unwrap()
                .iter()
                .filter_map(|line| {
                    let (method, target) = line.split_once(' ')?;
                    let path = target.split('?').next()?;
                    if upkeep(method, path) {
                        return None;
                    }
                    if method != "GET" {
                        return Some(line.clone());
                    }
                    if path == "/_matrix/client/v3/joined_rooms" {
                        return Some("joined_rooms".to_owned());
                    }
                    if path.contains("/state/m.room.member/") {
                        if line.ends_with(" (join)") {
                            return None;
                        }
                        return Some(format!("ask {}", name_in(target).unwrap_or("?")));
                    }
                    if path == "/_matrix/client/v3/sync" && !about_no_room(target) {
                        return Some(format!("classic sync {}", name_in(target).unwrap_or("?")));
                    }
                    None
                })
                .collect()
        }

        /// [`Self::asked`] without the list of joined rooms, which an account
        /// started again asks for by itself (`witness_now`).
        fn asked_of_rooms(&self) -> Vec<String> {
            let mut asked = self.asked();
            asked.retain(|line| line != "joined_rooms");
            asked
        }

        /// Whether nothing but reads went out since the setup, the client's
        /// own upkeep aside.
        fn only_reads(&self) -> bool {
            self.log.lock().unwrap().iter().all(|line| {
                let (method, target) = line.split_once(' ').unwrap();
                method == "GET" || upkeep(method, target.split('?').next().unwrap())
            })
        }

        async fn own_event_id(&self, id: &str) -> Option<String> {
            self.room(id)
                .own_membership()
                .await
                .unwrap()
                .member_event_id
                .map(|id| id.to_string())
        }

        /// Applies a sliding sync response with `room` in it, as the sync
        /// would.
        async fn sync(&self, id: &str, room: http::response::Room) {
            let mut response = http::Response::new("1".to_owned());
            response.rooms.insert(RoomId::parse(id).unwrap(), room);
            self.active
                .client
                .process_sliding_sync_test_helper(&response, &RequestedRequiredStates::default())
                .await
                .unwrap();
        }

        /// The same account, started again on its data.
        async fn restart(self) -> Self {
            let (account, active) = restarted(self.account, &self.dir).await;
            active.membership_checks.lock().unwrap().apart = APART_HERE;
            Self {
                account,
                active,
                dir: self.dir,
                log: self.log,
            }
        }

        /// Makes the last question about each room long ago, so that it may
        /// be asked about again.
        fn apart(&self) {
            self.active.checks().last.clear();
        }

        async fn end(self) {
            self.account.shutdown().await;
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// An account in `rooms`, on a homeserver that answers the question
    /// about the account's membership of a room with `said(name)` and its
    /// `n`th list of joined rooms with `joined(n)`.
    async fn account_in(
        rooms: &[&str],
        said: impl Fn(&str) -> (u16, Value) + Send + Sync + 'static,
        joined: impl Fn(usize) -> (u16, Value) + Send + Sync + 'static,
    ) -> Fixture {
        account_with(rooms, said, joined, |_| None).await
    }

    /// [`account_in`], on a homeserver that answers a request with `first`
    /// when it gives an answer.
    async fn account_with(
        rooms: &[&str],
        said: impl Fn(&str) -> (u16, Value) + Send + Sync + 'static,
        joined: impl Fn(usize) -> (u16, Value) + Send + Sync + 'static,
        first: impl Fn(&Received) -> Option<(u16, Value)> + Send + Sync + 'static,
    ) -> Fixture {
        let lists = AtomicUsize::new(0);
        // What `said` answered for each room's question under way: its first
        // request asks, the others use the same answer.
        let answers: Mutex<HashMap<String, (u16, Value)>> = Mutex::default();
        // A join reads the account's own member event once it is answered,
        // as the question does first: that read is no question. The rooms
        // joined since the setup whose read is still to come, and the log,
        // where such a read is marked " (join)".
        let joining: Mutex<HashSet<String>> = Mutex::default();
        let log_here: Arc<Mutex<Option<Log>>> = Arc::default();
        let log_there = log_here.clone();
        let setting_up = Arc::new(AtomicBool::new(true));
        let set_up = setting_up.clone();
        let (account, active, dir, log) = signed_in(move |received: &Received| {
            let path = received.path.as_str();
            if !set_up.load(SeqCst)
                && let Some(answer) = first(received)
            {
                return Some(answer);
            }
            Some(
                if received.method == "POST" && (path.ends_with("/join") || path.contains("/join/"))
                {
                    let name = name_in(path)?;
                    if !set_up.load(SeqCst) {
                        joining.lock().unwrap().insert(name.to_owned());
                    }
                    (200, json!({ "room_id": format!("!{name}:example.org") }))
                } else if received.method == "GET"
                    && path.contains("/state/m.room.member/")
                    && !set_up.load(SeqCst)
                {
                    // The question's first request. (A join reads the
                    // account's own member event too: it is left
                    // unanswered, and marked in the log.)
                    let name = name_in(path)?;
                    if joining.lock().unwrap().remove(name) {
                        if let Some(log) = log_there.lock().unwrap().as_ref() {
                            let line = format!("GET {}", received.target);
                            let mut log = log.lock().unwrap();
                            if let Some(entry) = log.iter_mut().rev().find(|entry| **entry == line)
                            {
                                entry.push_str(" (join)");
                            }
                        }
                        return None;
                    }
                    let said = said(name);
                    answers
                        .lock()
                        .unwrap()
                        .insert(name.to_owned(), said.clone());
                    member_read(&said, &format!("!{name}:example.org"))
                } else if received.method == "POST" && received.body["conn_id"] == QUESTION {
                    let room = received.body["room_subscriptions"]
                        .as_object()?
                        .keys()
                        .next()?
                        .clone();
                    let name = name_in(&room)?;
                    let said = answers
                        .lock()
                        .unwrap()
                        .get(name)
                        .cloned()
                        .unwrap_or_else(|| said(name));
                    subscription(&said, &room)
                } else if path.contains("/state/m.room.encryption") {
                    (
                        404,
                        json!({ "errcode": "M_NOT_FOUND", "error": "not encrypted" }),
                    )
                } else if received.method == "PUT" && path.contains("/send/") {
                    (200, json!({ "event_id": "$sent" }))
                } else if received.method == "POST"
                    && (path.ends_with("/leave") || path.ends_with("/forget"))
                {
                    (200, json!({}))
                } else if path == "/_matrix/client/v3/joined_rooms" {
                    if set_up.load(SeqCst) {
                        return Some(listing(&[]));
                    }
                    joined(lists.fetch_add(1, SeqCst))
                } else if path.contains("/typing/") {
                    (
                        403,
                        json!({ "errcode": "M_FORBIDDEN", "error": "You are not in this room." }),
                    )
                } else {
                    return None;
                },
            )
        })
        .await;
        for id in rooms {
            active
                .client
                .join_room_by_id(&RoomId::parse(*id).unwrap())
                .await
                .expect("joined");
        }
        // The sync has nothing to sync here; failing, it would take the
        // account offline and back every moment.
        assert!(crate::account::stop_sync(&active.sync).await);
        // What the account asks by itself as it starts (`witness_now`) is
        // answered here, and not asked again in the test.
        let then: BTreeSet<_> = rooms.iter().map(|id| RoomId::parse(*id).unwrap()).collect();
        until("the question at the start to be answered", || {
            let mut witnessed = active.witnessed();
            if !witnessed.asking {
                witnessed.joined_then = Some(then.clone());
                witnessed.answered_at = None;
            }
            !witnessed.asking
        })
        .await;
        *log_here.lock().unwrap() = Some(log.clone());
        log.lock().unwrap().clear();
        setting_up.store(false, SeqCst);
        active.membership_checks.lock().unwrap().apart = APART_HERE;
        Fixture {
            account,
            active,
            dir,
            log,
        }
    }

    /// How long after a question about a room the next may start, in these
    /// tests: longer than any stall of a busy machine. `Fixture::apart` is
    /// what makes it pass.
    const APART_HERE: Duration = Duration::from_secs(60 * 60);

    fn hall() -> OwnedRoomId {
        RoomId::parse(HALL).unwrap()
    }

    fn marked(n: usize) -> Pass {
        Pass {
            marked: n,
            ..Pass::default()
        }
    }

    fn restored(n: usize) -> Pass {
        Pass {
            restored: n,
            ..Pass::default()
        }
    }

    fn deferred(n: usize) -> Pass {
        Pass {
            deferred: n,
            ..Pass::default()
        }
    }

    /// Records the room as left on this device, as a sync, a mark or the
    /// user would have.
    async fn left_here(f: &Fixture, id: &str) {
        let room = f.room(id);
        let ticket = f.active.client.own_membership_ticket();
        assert!(
            room.settle_own_membership(ticket, ServerMembership::Left(None), || true)
                .await
                .unwrap()
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_list_of_a_moment_ago_that_names_the_rooms_here_is_enough() {
        let f = account_in(
            &[HALL, YARD],
            |_| joined(HALL, "$join"),
            |_| listing(&[HALL, YARD]),
        )
        .await;
        f.active.witnessed().answered_at = Some(Instant::now());
        // Every room as the homeserver said a moment ago: nothing to ask.
        assert_eq!(
            f.active.reconcile_joined_rooms().await.unwrap(),
            Pass::default()
        );
        assert!(f.asked().is_empty(), "{:?}", f.asked());
        // The slow pass, with an answer of long ago, asks.
        f.active.witnessed().answered_at = None;
        f.active.reconcile_joined_rooms().await.unwrap();
        assert_eq!(f.asked(), ["joined_rooms"]);
        // So does one that finds a room the list does not go with.
        f.log.lock().unwrap().clear();
        f.active.witnessed().answered_at = Some(Instant::now());
        f.active
            .witnessed()
            .joined_then
            .as_mut()
            .unwrap()
            .remove(&hall());
        f.active.reconcile_joined_rooms().await.unwrap();
        assert_eq!(f.asked(), ["joined_rooms"]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_ban_the_sync_never_brought_is_recorded_with_its_event() {
        let f = account_in(&[HALL], |_| left(HALL, "ban", "$ban"), |_| listing(&[])).await;
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(1));
        let room = f.room(HALL);
        assert_eq!(room.state(), RoomState::Banned);
        // Who banned the account, and why, as a sync would have stored it.
        let me = room
            .get_member_no_sync(&f.active.user_id)
            .await
            .unwrap()
            .expect("the account's member event");
        assert_eq!(*me.membership(), MembershipState::Ban);
        assert_eq!(me.event().reason(), Some("spam"));
        assert_eq!(me.event().sender(), "@boss:example.org");
        assert_eq!(f.asked(), ["joined_rooms", "ask hall"]);
        assert!(f.only_reads(), "{:?}", f.log);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_room_the_homeserver_no_longer_serves_is_left_without_an_event() {
        // Continuwuity after a kick or a ban it never sent, in a room whose
        // history is shared: it neither shows the account its member event
        // nor serves the room, and nothing tells a ban from a leave. The room
        // is left, and keeps no member event of the account's that says it
        // is in it.
        let f = account_in(&[HALL], |_| nothing(), |_| listing(&[])).await;
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(1));
        let room = f.room(HALL);
        assert_eq!(room.state(), RoomState::Left);
        assert!(
            room.get_member_no_sync(&f.active.user_id)
                .await
                .unwrap()
                .is_none()
        );
        // Neither served nor shown, and, asked last, not listed as joined.
        assert_eq!(f.asked(), ["joined_rooms", "ask hall", "joined_rooms"]);
        assert!(f.only_reads(), "{:?}", f.log);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_check_of_the_room_on_screen_closes_it_only_on_a_certain_answer() {
        // Continuwuity hides the account's own member event when it cannot
        // read the room's state, and leaves a joined room out of a sliding
        // sync when it cannot read its timeline: the room is still on the
        // list of joined rooms, so it stays open.
        let f = account_in(&[HALL], |_| nothing(), |_| listing(&[HALL])).await;
        assert!(!f.active.check_room(&hall()).await.unwrap());
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert_eq!(f.asked(), ["ask hall", "joined_rooms"]);
        f.end().await;
        // Served without the account's membership (Tuwunel when it cannot
        // read a ban), and not listed: nothing settles it, the question
        // fails and the room stays as it is, to be asked again.
        let served_without = answer(json!({ "join": { HALL: {
            "timeline": { "events": [{
                "type": "m.room.message", "sender": "@frank:example.org",
                "event_id": "$m", "origin_server_ts": 2,
                "content": { "msgtype": "m.text", "body": "hi" },
            }] },
        } } }));
        let f = account_in(&[HALL], move |_| served_without.clone(), |_| listing(&[])).await;
        f.active.check_room(&hall()).await.unwrap_err();
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        f.end().await;
    }

    /// The rooms are compared once after a long trouble, and not after the
    /// short ones between.
    #[test]
    fn a_long_trouble_that_ends_calls_for_one_comparison() {
        let mut unanswered = false;
        for (reach, compare) in [
            (Reach::Troubled, false),
            (Reach::Well, false),
            (Reach::Troubled, false),
            (Reach::Busy, false),
            (Reach::Troubled, false),
            (Reach::Well, true),
            (Reach::Troubled, false),
            (Reach::Well, false),
            (Reach::Lost, false),
            (Reach::Well, true),
        ] {
            assert_eq!(
                answered_again(&mut unanswered, reach),
                compare,
                "at {reach:?}"
            );
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_room_lists_count_tells_when_rooms_are_missing() {
        let f = account_in(&[HALL, YARD], |_| nothing(), |_| listing(&[])).await;
        // Two rooms joined here.
        for (count, before, missing) in [
            (None, None, false),
            (None, Some(2), false),
            (Some(2), None, false),
            (Some(3), Some(2), false),
            (Some(2), Some(2), false),
            // The homeserver stopped counting a room: Continuwuity after a
            // kick or a ban it sends nothing about.
            (Some(2), Some(3), true),
            (Some(1), None, true),
            (Some(1), Some(1), true),
        ] {
            assert_eq!(
                rooms_missing(&f.active, count, before),
                missing,
                "{count:?} after {before:?}"
            );
        }
        for (count, before, unheard_of) in [
            (None, Some(2), false),
            (Some(3), None, false),
            (Some(2), Some(1), false),
            (Some(3), Some(3), false),
            (Some(3), Some(2), true),
        ] {
            assert_eq!(
                rooms_unheard_of(&f.active, count, before),
                unheard_of,
                "{count:?} after {before:?}"
            );
        }
        left_here(&f, YARD).await;
        assert!(!rooms_missing(&f.active, Some(1), None));
        assert!(rooms_missing(&f.active, Some(0), None));
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_pass_the_count_asks_for_does_not_wait_for_the_last_question() {
        // The room on screen was checked a moment ago, joined; then the
        // account is kicked, and the room list's count falls.
        let reads = AtomicUsize::new(0);
        let f = account_in(
            &[HALL],
            move |_| {
                if reads.fetch_add(1, SeqCst) == 0 {
                    joined(HALL, "$j")
                } else {
                    nothing()
                }
            },
            |_| listing(&[]),
        )
        .await;
        assert!(!f.active.check_room(&hall()).await.unwrap());
        // An ordinary pass leaves the room asked about a moment ago alone,
        // for an urgent pass soon.
        assert_eq!(
            f.active.reconcile_joined_rooms().await.unwrap(),
            deferred(1)
        );
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        // The one the count asks for does not.
        f.active.checks().unsettled.look_anew();
        assert_eq!(
            f.active.compare_joined_rooms(true).await.unwrap(),
            marked(1)
        );
        assert_eq!(f.room(HALL).state(), RoomState::Left);
        assert_eq!(
            f.asked(),
            [
                "ask hall",
                "joined_rooms",
                "joined_rooms",
                "ask hall",
                "joined_rooms"
            ]
        );
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_pass_leaves_a_room_this_client_is_changing_to_its_answer() {
        // A leave of this client's is on its way, and the list already
        // leaves the room out: the leave's answer settles it.
        let f = account_in(&[HALL], |_| left(HALL, "leave", "$left"), |_| listing(&[])).await;
        f.active.note_membership_action(&hall());
        // Left for later, not dropped: compared again soon.
        let pass = f.active.compare_joined_rooms(true).await;
        assert_eq!(pass.as_ref().unwrap(), &deferred(1));
        assert_eq!(after_pass(&pass, false, Duration::ZERO), (DEFERRED, true));
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert_eq!(f.asked(), ["joined_rooms"]);
        // Once answered, the next pass asks as ever.
        f.active.note_membership_action(&hall());
        sleep(DEFERRED).await;
        assert_eq!(
            f.active.compare_joined_rooms(true).await.unwrap(),
            marked(1)
        );
        assert_eq!(f.asked(), ["joined_rooms", "joined_rooms", "ask hall"]);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_fall_of_the_count_during_a_check_is_compared_again() {
        // The room on screen is being checked, and the homeserver has
        // answered "joined" but the answer is still on its way; then the
        // account is kicked, the count falls, and the pass it asks for finds
        // the room being asked about. The pass is not lost: once the check
        // is over, the room is compared again and closed.
        let kicked = Arc::new(AtomicBool::new(false));
        let out = kicked.clone();
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        let hold_first = Arc::new(AtomicBool::new(true));
        let f = account_with(
            &[HALL],
            move |_| {
                if out.load(SeqCst) {
                    nothing()
                } else {
                    joined(HALL, "$j")
                }
            },
            |_| listing(&[]),
            move |received| {
                (received.path.contains("/state/m.room.member/") && hold_first.swap(false, SeqCst))
                    .then(|| {
                        held.hold();
                        member_read(&joined(HALL, "$j"), HALL)
                    })
            },
        )
        .await;
        let active = f.active.clone();
        let check = tokio::spawn(async move { active.check_room(&hall()).await });
        gate.reached().await;
        kicked.store(true, SeqCst);
        let pass = f.active.compare_joined_rooms(true).await;
        assert_eq!(pass.as_ref().unwrap(), &deferred(1));
        let (wait, urgent) = after_pass(&pass, true, Duration::ZERO);
        assert_eq!((wait, urgent), (DEFERRED, true));
        gate.open();
        assert!(
            !check.await.unwrap().unwrap(),
            "the held answer said joined"
        );
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        sleep(wait).await;
        assert_eq!(
            f.active.compare_joined_rooms(urgent).await.unwrap(),
            marked(1)
        );
        assert_eq!(f.room(HALL).state(), RoomState::Left);
        f.end().await;
    }

    #[test]
    fn work_a_pass_could_not_finish_is_never_dropped() {
        let limit = || -> Result<Pass> {
            let mut error = BackendError::internal("slow down");
            error.matrix = Some(dirac_protocol::MatrixErrorInfo {
                status: 429,
                errcode: "M_LIMIT_EXCEEDED".to_owned(),
                retry_after_ms: Some(9_000),
            });
            Err(error)
        };
        let held_back = || Pass {
            held_back: true,
            ..Pass::default()
        };
        let ms = Duration::from_millis;
        for (pass, urgent, limited, expected) in [
            (Ok(Pass::default()), true, ms(0), (INTERVAL, false)),
            (Ok(marked(1)), true, ms(0), (INTERVAL, false)),
            (Ok(deferred(1)), false, ms(0), (DEFERRED, true)),
            (Ok(deferred(1)), true, ms(7_000), (ms(7_000), true)),
            (Ok(held_back()), true, ms(0), (DEFERRED, true)),
            (Ok(held_back()), false, ms(0), (INTERVAL, false)),
            (limit(), true, ms(9_000), (ms(9_000), true)),
            (limit(), false, ms(9_000), (INTERVAL, false)),
        ] {
            assert_eq!(
                after_pass(&pass, urgent, limited),
                expected,
                "{pass:?} {urgent}"
            );
        }
    }

    /// A homeserver that serves a room and says neither that the account is in
    /// it nor that it is not: the room stays as it is, and the homeserver is
    /// asked again, but not every two seconds from then on.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_room_that_is_never_settled_is_asked_about_less_and_less() {
        let unclear = |_: &str| {
            answer(json!({ "join": { HALL: { "state": { "events": [{
                "type": "m.room.name", "state_key": "", "sender": "@boss:example.org",
                "event_id": "$name", "origin_server_ts": 5, "content": { "name": "Hall" },
            }] } } } }))
        };
        let f = account_in(&[HALL], unclear, |_| listing(&[])).await;
        let hour = Duration::from_secs(60 * 60);
        let began = Instant::now();
        let (mut passed, mut passes, mut urgent) = (Duration::ZERO, 0, true);
        while passed < hour {
            f.active.checks().clock = Some(began + passed);
            let pass = f.active.compare_joined_rooms(urgent).await;
            assert_eq!(pass.as_ref().unwrap(), &deferred(1));
            let (wait, again) = f.active.checks().after(&pass, urgent);
            assert!(again && wait <= INTERVAL, "{wait:?}");
            if passes == 0 {
                assert_eq!(wait, DEFERRED);
            }
            (passed, passes, urgent) = (passed + wait, passes + 1, again);
            assert!(passes < 20, "{passes} passes in {passed:?}");
        }
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        // Once something changed, the next is as soon as the first.
        f.active.checks().unsettled.look_anew();
        let pass = f.active.compare_joined_rooms(true).await;
        assert_eq!(f.active.checks().after(&pass, true), (DEFERRED, true));
        f.end().await;
    }

    /// A room the homeserver never settles does not hold up another that it
    /// cannot settle for a moment, nor is it asked about with it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_room_that_is_never_settled_holds_up_no_other() {
        let kicked = Arc::new(AtomicBool::new(false));
        let answers = Arc::new(AtomicBool::new(false));
        let (out, answered) = (kicked.clone(), answers.clone());
        let f = account_in(
            &[HALL, YARD],
            move |name| match name == "yard" && answered.load(SeqCst) {
                true => nothing(),
                false => (500, json!({ "errcode": "M_UNKNOWN", "error": "down" })),
            },
            move |_| match out.load(SeqCst) {
                true => listing(&[]),
                false => listing(&[YARD]),
            },
        )
        .await;
        let pass = async |at: Instant| {
            f.active.checks().clock = Some(at);
            let pass = f.active.compare_joined_rooms(true).await;
            let (wait, again) = f.active.checks().after(&pass, true);
            assert!(again);
            (pass.unwrap(), wait)
        };
        let about_hall = || f.asked().iter().filter(|line| *line == "ask hall").count();
        let mut now = Instant::now();
        for _ in 0..8 {
            let (made, wait) = pass(now).await;
            assert_eq!(made, deferred(1));
            now += wait;
        }
        assert_eq!(about_hall(), 8);

        // The hall was just asked about, and waits for long: then the account
        // is removed from the yard.
        let (_, wait) = pass(now).await;
        assert!(wait > DEFERRED * 100, "{wait:?}");
        now += DEFERRED;
        kicked.store(true, SeqCst);
        assert_eq!(pass(now).await, (deferred(2), DEFERRED));
        answers.store(true, SeqCst);
        now += DEFERRED;
        let (made, _) = pass(now).await;
        assert_eq!((made.marked, made.deferred), (1, 1));
        assert_eq!(f.room(YARD).state(), RoomState::Left);
        assert_eq!(about_hall(), 9, "asked about with the yard");
        f.end().await;
    }

    /// Rooms on the homeserver's list that its sync never sends are not asked
    /// for again and again while others were never asked for.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn rooms_that_never_come_leave_the_others_their_turn() {
        let f = account_in(&[HALL], |_| nothing(), |_| listing(&[HALL])).await;
        f.active.checks().apart = Duration::ZERO;
        let unknown: BTreeSet<OwnedRoomId> = (0..BROUGHT_IN + 5)
            .map(|n| RoomId::parse(format!("!unknown{n}:example.org")).unwrap())
            .collect();
        let pass = || {
            let rooms = f.active.to_bring_in(unknown.iter());
            // None of them came.
            f.active.checks().running.clear();
            rooms.into_iter().collect::<BTreeSet<_>>()
        };
        let first = pass();
        assert_eq!(first.len(), BROUGHT_IN);
        let second = pass();
        assert_eq!(second.len(), BROUGHT_IN);
        assert_eq!(first.union(&second).count(), unknown.len());
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_pass_the_homeserver_limits_is_held_back_and_kept() {
        let f = account_in(&[HALL], |_| nothing(), |_| listing(&[])).await;
        f.active.checks().limited_until = Some(Instant::now() + Duration::from_secs(60));
        let pass = f.active.compare_joined_rooms(true).await.unwrap();
        assert!(pass.held_back);
        assert!(f.asked().is_empty(), "{:?}", f.asked());
        let (wait, urgent) = after_pass(&Ok(pass), true, f.active.checks().limited_for());
        assert!(urgent && wait > Duration::from_secs(50), "{wait:?}");
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_invitation_over_a_joined_room_is_recorded() {
        // Kicked and invited again, and the sync brought neither.
        let f = account_in(&[HALL], |_| invited(HALL), |_| listing(&[])).await;
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(1));
        let room = f.room(HALL);
        assert_eq!(room.state(), RoomState::Invited);
        let me = room
            .get_member_no_sync(&f.active.user_id)
            .await
            .unwrap()
            .expect("the invitation");
        assert_eq!(*me.membership(), MembershipState::Invite);
        assert_eq!(me.event().sender(), "@frank:example.org");
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_failed_question_changes_nothing() {
        let f = account_in(
            &[HALL],
            |_| (500, json!({ "errcode": "M_UNKNOWN", "error": "down" })),
            |_| listing(&[]),
        )
        .await;
        // Asked again soon.
        assert_eq!(
            f.active.reconcile_joined_rooms().await.unwrap(),
            deferred(1)
        );
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert_eq!(f.asked(), ["joined_rooms", "ask hall"]);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_limit_or_a_refused_token_ends_the_pass() {
        for refusal in [
            (
                429,
                json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "slow down", "retry_after_ms": 90000 }),
            ),
            (
                401,
                json!({ "errcode": "M_UNKNOWN_TOKEN", "error": "Invalid access token" }),
            ),
        ] {
            let status = refusal.0;
            let f = account_in(&[HALL, YARD], move |_| refusal.clone(), |_| listing(&[])).await;
            let error = f.active.reconcile_joined_rooms().await.unwrap_err();
            if status == 429 {
                assert_eq!(error.matrix.and_then(|m| m.retry_after_ms), Some(90000));
            }
            assert_eq!(
                f.asked().len(),
                2,
                "one room asked, then nothing: {:?}",
                f.asked()
            );
            assert_eq!(f.room(HALL).state(), RoomState::Joined);
            assert_eq!(f.room(YARD).state(), RoomState::Joined);
            f.end().await;
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_unreadable_list_ends_the_pass() {
        let f = account_in(
            &[HALL, YARD],
            |_| nothing(),
            |_| (200, json!({ "joined_rooms": [HALL, null] })),
        )
        .await;
        f.active.reconcile_joined_rooms().await.unwrap_err();
        assert_eq!(f.asked(), ["joined_rooms"]);
        assert_eq!(f.room(YARD).state(), RoomState::Joined);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_listed_room_comes_back_only_when_the_homeserver_says_joined() {
        for (said, pass, state) in [
            (
                left(HALL, "leave", "$leave"),
                marked(0),
                Some(RoomState::Left),
            ),
            (
                left(HALL, "ban", "$ban"),
                marked(0),
                Some(RoomState::Banned),
            ),
            // Neither shown nor served, but on the list of joined rooms, asked
            // last: joined (Continuwuity can leave a joined room out of a
            // sliding sync when it cannot read its timeline).
            (nothing(), restored(1), Some(RoomState::Joined)),
            // No answer: as it was, and asked again soon.
            (
                (500, json!({ "errcode": "M_UNKNOWN", "error": "down" })),
                deferred(1),
                Some(RoomState::Left),
            ),
        ] {
            let shown = said.1.to_string();
            let f = account_in(&[HALL], move |_| said.clone(), |_| listing(&[HALL])).await;
            left_here(&f, HALL).await;
            assert_eq!(
                f.active.reconcile_joined_rooms().await.unwrap(),
                pass,
                "{shown}"
            );
            assert_eq!(
                f.active.client.get_room(&hall()).map(|room| room.state()),
                state,
                "{shown}"
            );
            f.end().await;
        }

        let f = account_in(&[HALL], |_| joined(HALL, "$back"), |_| listing(&[HALL])).await;
        left_here(&f, HALL).await;
        assert_eq!(
            f.active.reconcile_joined_rooms().await.unwrap(),
            restored(1)
        );
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert_eq!(f.own_event_id(HALL).await.as_deref(), Some("$back"));
        assert_eq!(f.asked(), ["joined_rooms", "ask hall"]);
        assert!(f.only_reads(), "{:?}", f.log);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_wrong_mark_is_corrected_by_the_same_rule() {
        // Marked on a stale leave, and listed with the account's join later.
        let reads = AtomicUsize::new(0);
        let f = account_in(
            &[HALL],
            move |_| {
                if reads.fetch_add(1, SeqCst) == 0 {
                    left(HALL, "leave", "$leave")
                } else {
                    joined(HALL, "$back")
                }
            },
            |n| {
                if n == 0 {
                    listing(&[])
                } else {
                    listing(&[HALL])
                }
            },
        )
        .await;
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(1));
        assert_eq!(f.room(HALL).state(), RoomState::Left);
        assert_eq!(f.own_event_id(HALL).await.as_deref(), Some("$leave"));

        f.apart();
        assert_eq!(
            f.active.reconcile_joined_rooms().await.unwrap(),
            restored(1)
        );
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert_eq!(f.own_event_id(HALL).await.as_deref(), Some("$back"));
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_search_index_follows_a_recorded_leave_and_return() {
        let reads = AtomicUsize::new(0);
        let f = account_in(
            &[HALL],
            move |_| {
                if reads.fetch_add(1, SeqCst) == 0 {
                    left(HALL, "leave", "$leave")
                } else {
                    joined(HALL, "$back")
                }
            },
            |n| {
                if n == 0 {
                    listing(&[])
                } else {
                    listing(&[HALL])
                }
            },
        )
        .await;
        f.active
            .search_pick_room(PickRoomParams {
                room_id: HALL.to_owned(),
                picked: true,
            })
            .await
            .unwrap();
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(1));
        // As a leave the sync brought: the room takes no more text, and is
        // no longer picked.
        let (picked, closed) = f.active.search_picks_and_closed().await;
        assert!(!picked.contains(&HALL.to_owned()), "{picked:?}");
        assert_eq!(closed, [HALL]);

        f.apart();
        assert_eq!(
            f.active.reconcile_joined_rooms().await.unwrap(),
            restored(1)
        );
        let (_, closed) = f.active.search_picks_and_closed().await;
        assert!(closed.is_empty(), "{closed:?}");
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_left_room_not_listed_costs_nothing() {
        let f = account_in(&[HALL], |_| joined(HALL, "$j"), |_| listing(&[])).await;
        left_here(&f, HALL).await;
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(0));
        assert_eq!(f.asked(), ["joined_rooms"]);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_room_this_client_just_left_is_not_restored_by_an_earlier_question() {
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        let f = account_in(
            &[HALL],
            move |_| {
                held.hold();
                joined(HALL, "$stale-join")
            },
            |_| listing(&[HALL]),
        )
        .await;
        left_here(&f, HALL).await;
        let active = f.active.clone();
        let pass = tokio::spawn(async move { active.reconcile_joined_rooms().await });
        gate.reached().await;
        // The user's leave finishes while the homeserver answers; the next
        // question, asked after it, is held no more.
        f.active
            .note_membership_action(&RoomId::parse(HALL).unwrap());
        gate.open();
        let pass = pass.await.unwrap().unwrap();
        // Asked again after the leave: the homeserver's later answer counts.
        assert_eq!(
            f.asked().iter().filter(|a| *a == "ask hall").count(),
            2,
            "{:?}",
            f.asked()
        );
        assert_eq!(pass, restored(1));
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn joining_leaving_and_forgetting_here_are_counted() {
        let f = account_in(&[HALL], |_| joined(HALL, "$j"), |_| listing(&[HALL])).await;
        let hall = RoomId::parse(HALL).unwrap();
        let params = || RoomParams {
            room_id: HALL.to_owned(),
        };
        let mut seen = f.active.membership_actions(&hall);
        f.active.leave(params()).await.unwrap();
        assert!(f.active.membership_actions(&hall) > seen);
        seen = f.active.membership_actions(&hall);
        f.active.forget(params()).await.unwrap();
        assert!(f.active.membership_actions(&hall) > seen);
        seen = f.active.membership_actions(&hall);
        f.active
            .join(JoinParams {
                id_or_alias: HALL.to_owned(),
                via: vec![],
            })
            .await
            .unwrap();
        assert!(f.active.membership_actions(&hall) > seen);
        f.end().await;
    }

    /// A join by address of a room being forgotten waits for the forget:
    /// the address is looked up first, and the room it names is joined by
    /// its ID once the homeserver answered the forget, never meanwhile.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_join_by_alias_waits_for_a_forget_of_its_room() {
        let answer = Arc::new(AtomicBool::new(false));
        let answering = answer.clone();
        let (account, active, dir, log) = signed_in(move |received: &Received| {
            let path = received.path.as_str();
            Some(
                if received.method == "POST" && (path.ends_with("/join") || path.contains("/join/"))
                {
                    (200, json!({ "room_id": HALL }))
                } else if path.contains("/directory/room/") {
                    (200, json!({ "room_id": HALL, "servers": ["example.org"] }))
                } else if path.contains("/state/m.room.encryption") {
                    (
                        404,
                        json!({ "errcode": "M_NOT_FOUND", "error": "not encrypted" }),
                    )
                } else if received.method == "POST" && path.ends_with("/leave") {
                    (200, json!({}))
                } else if received.method == "POST" && path.ends_with("/forget") {
                    tokio::task::block_in_place(|| {
                        while !answering.load(SeqCst) {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                    });
                    (200, json!({}))
                } else {
                    return None;
                },
            )
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        assert!(crate::account::stop_sync(&active.sync).await);
        active
            .leave(RoomParams {
                room_id: HALL.to_owned(),
            })
            .await
            .unwrap();
        log.lock().unwrap().clear();
        let sent = |what: &str| {
            log.lock()
                .unwrap()
                .iter()
                .position(|line| line.starts_with("POST") && line.contains(what))
        };
        let forgetting = {
            let active = active.clone();
            tokio::spawn(async move {
                active
                    .forget(RoomParams {
                        room_id: HALL.to_owned(),
                    })
                    .await
            })
        };
        for _ in 0..400 {
            if sent("/forget").is_some() {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        assert!(sent("/forget").is_some(), "the forget was not sent");
        let joining = {
            let active = active.clone();
            tokio::spawn(async move {
                active
                    .join(JoinParams {
                        id_or_alias: "#hall:example.org".to_owned(),
                        via: vec![],
                    })
                    .await
            })
        };
        for _ in 0..400 {
            if log
                .lock()
                .unwrap()
                .iter()
                .any(|line| line.contains("/directory/room/"))
            {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        sleep(Duration::from_millis(300)).await;
        // Let go before any assertion: a held answer would keep the test
        // from ending.
        let joined_early = sent("/join");
        answer.store(true, SeqCst);
        assert_eq!(
            joined_early, None,
            "joined while the room was being forgotten"
        );
        forgetting.await.unwrap().unwrap();
        assert_eq!(joining.await.unwrap().unwrap().room_id, HALL);
        let joined = sent("/join").expect("joined");
        assert!(joined > sent("/forget").unwrap());
        let line = log.lock().unwrap()[joined].clone();
        assert!(
            line.contains("/join/!hall") || line.contains("/join/%21hall"),
            "not joined by the room's ID: {line}"
        );
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_message_stopped_while_the_room_was_left_goes_out_once_when_it_comes_back() {
        let reads = AtomicUsize::new(0);
        let f = account_in(
            &[HALL],
            move |_| {
                if reads.fetch_add(1, SeqCst) == 0 {
                    left(HALL, "leave", "$kick")
                } else {
                    joined(HALL, "$back")
                }
            },
            |n| {
                if n == 0 {
                    listing(&[])
                } else {
                    listing(&[HALL])
                }
            },
        )
        .await;
        let room = f.room(HALL);
        let queue = room.send_queue();
        // The account releases the send queues in a startup task. Wait
        // until it has enabled this room before holding the message here.
        tokio::time::timeout(Duration::from_secs(30), async {
            while !queue.is_enabled() {
                sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("startup released the room's queue");
        queue.set_enabled(false);
        let handle = queue
            .send(RoomMessageEventContent::text_plain("still here").into())
            .await
            .expect("queued");
        let txn = handle.transaction_id().to_string();
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(1));

        // The queue tries while the room is left here, and gives up on it.
        queue.set_enabled(true);
        let stopped = async {
            for _ in 0..200 {
                let (echoes, _) = queue.subscribe().await.unwrap();
                if echoes.iter().any(|echo| {
                    echo.transaction_id.as_str() == txn
                        && matches!(
                            &echo.content,
                            LocalEchoContent::Event {
                                send_error: Some(QueueWedgeError::GenericApiError { msg }),
                                ..
                            } if msg.starts_with("wrong room state")
                        )
                }) {
                    return true;
                }
                sleep(Duration::from_millis(25)).await;
            }
            false
        };
        assert!(stopped.await, "the message was never stopped");

        until_checked(&f).await;
        f.apart();
        assert_eq!(
            f.active.reconcile_joined_rooms().await.unwrap(),
            restored(1)
        );
        let sends = || {
            f.log
                .lock()
                .unwrap()
                .iter()
                .filter(|line| line.starts_with("PUT ") && line.contains("/send/m.room.message/"))
                .cloned()
                .collect::<Vec<_>>()
        };
        for _ in 0..200 {
            if !sends().is_empty() {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        // Once, under the transaction ID it was queued with.
        sleep(Duration::from_millis(500)).await;
        let sends = sends();
        assert_eq!(sends.len(), 1, "{sends:?}");
        assert!(
            sends[0].contains(&format!("/send/m.room.message/{txn}")),
            "{sends:?}"
        );
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_room_joined_after_the_snapshot_is_never_asked_about() {
        // The homeserver's list was read before the yard's join reached it.
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        let f = account_in(
            &[HALL],
            |name| {
                if name == "yard" {
                    left(YARD, "leave", "$old-leave")
                } else {
                    joined(HALL, "$j")
                }
            },
            move |n| {
                if n == 0 {
                    held.hold();
                }
                listing(&[HALL])
            },
        )
        .await;
        let active = f.active.clone();
        let pass = tokio::spawn(async move { active.reconcile_joined_rooms().await });
        gate.reached().await;
        f.active
            .client
            .join_room_by_id(&RoomId::parse(YARD).unwrap())
            .await
            .expect("joined");
        gate.open();
        assert_eq!(pass.await.unwrap().unwrap(), marked(0));
        assert_eq!(f.room(YARD).state(), RoomState::Joined);
        assert!(
            !f.asked().iter().any(|a| a.starts_with("ask")),
            "{:?}",
            f.asked()
        );
        f.end().await;
    }

    fn own_join_in_required_state(event_id: &str) -> http::response::Room {
        let mut room = http::response::Room::new();
        room.required_state = vec![Raw::<AnySyncStateEvent>::from_json(
            serde_json::value::to_raw_value(&member("join", event_id)).unwrap(),
        )];
        room
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_newer_membership_from_the_sync_is_never_overwritten() {
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        let asks = Arc::new(AtomicUsize::new(0));
        let counted = asks.clone();
        let f = account_in(
            &[HALL],
            move |_| {
                if counted.fetch_add(1, SeqCst) == 0 {
                    held.hold();
                    left(HALL, "ban", "$ban")
                } else {
                    joined(HALL, "$rejoin")
                }
            },
            |_| listing(&[]),
        )
        .await;
        let active = f.active.clone();
        let pass = tokio::spawn(async move { active.reconcile_joined_rooms().await });
        gate.reached().await;
        // While the homeserver answers, the sync brings the account's join.
        f.sync(HALL, own_join_in_required_state("$rejoin")).await;
        gate.open();
        assert_eq!(pass.await.unwrap().unwrap(), marked(0));
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert_eq!(f.own_event_id(HALL).await.as_deref(), Some("$rejoin"));
        // The answer given before the sync's join was dropped, and the room
        // asked about again.
        assert_eq!(asks.load(SeqCst), 2);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn only_the_accounts_own_event_is_stored() {
        let mut someone_else = member("ban", "$ban");
        someone_else["state_key"] = json!("@other:example.org");
        let said = answer(json!({ "leave": { HALL: {
            "state": { "events": [member("leave", "$left")] },
            "timeline": { "events": [someone_else] },
        } } }));
        let f = account_in(&[HALL], move |_| said.clone(), |_| listing(&[])).await;
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(1));
        // Left, as the account's own event says, and not banned by someone
        // else's ban that came after it.
        assert_eq!(f.room(HALL).state(), RoomState::Left);
        assert_eq!(f.own_event_id(HALL).await.as_deref(), Some("$left"));
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stale_upgraded_room_never_touches_its_predecessor() {
        let f = account_in(
            &[OLD, HALL],
            |name| {
                if name == "old" {
                    joined(OLD, "$j")
                } else {
                    left(HALL, "ban", "$ban")
                }
            },
            |_| listing(&[OLD]),
        )
        .await;
        // The hall replaced the old room.
        let create = Raw::<AnySyncStateEvent>::from_json(
            serde_json::value::to_raw_value(&json!({
                "type": "m.room.create",
                "state_key": "",
                "sender": "@boss:example.org",
                "event_id": "$create",
                "origin_server_ts": 1,
                "content": {
                    "room_version": "11",
                    "predecessor": { "room_id": OLD },
                },
            }))
            .unwrap(),
        );
        let mut create =
            matrix_sdk_base::RawStateEventWithKeys::try_from_raw_state_event(create).unwrap();
        f.room(HALL)
            .update_and_save_room_info(|mut info| {
                info.handle_state_event(&mut create);
                (info, RoomInfoNotableUpdateReasons::empty())
            })
            .await
            .unwrap();
        assert_eq!(
            f.room(HALL)
                .predecessor_room()
                .map(|p| p.room_id.to_string()),
            Some(OLD.to_owned())
        );
        f.log.lock().unwrap().clear();

        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(1));
        assert_eq!(f.room(HALL).state(), RoomState::Banned);
        assert_eq!(f.room(OLD).state(), RoomState::Joined);
        assert_eq!(f.asked(), ["joined_rooms", "ask hall"]);
        assert!(f.only_reads(), "{:?}", f.log);
        f.end().await;
    }

    fn invitation() -> http::response::Room {
        let mut room = http::response::Room::new();
        room.invite_state = Some(vec![
            Raw::new(&json!({
                "type": "m.room.member",
                "sender": "@frank:example.org",
                "state_key": ME,
                "content": { "membership": "invite" },
            }))
            .unwrap()
            .cast_unchecked(),
        ]);
        room
    }

    /// The homeserver's answer that the account is invited, from Frank.
    fn stripped_invitation() -> ServerMembership {
        ServerMembership::Invited(vec![
            Raw::new(&json!({
                "type": "m.room.member",
                "sender": "@frank:example.org",
                "state_key": ME,
                "content": { "membership": "invite" },
            }))
            .unwrap()
            .cast_unchecked(),
        ])
    }

    async fn until(what: &str, check: impl Fn() -> bool) {
        for _ in 0..400 {
            if check() {
                return;
            }
            sleep(Duration::from_millis(25)).await;
        }
        panic!("timed out waiting for {what}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_room_in_doubt_is_asked_about_at_once() {
        let asks = Arc::new(AtomicUsize::new(0));
        let counted = asks.clone();
        let f = account_in(
            &[HALL],
            move |_| {
                counted.fetch_add(1, SeqCst);
                joined(HALL, "$j")
            },
            |_| listing(&[HALL]),
        )
        .await;
        // A late copy of the invitation the join answered.
        f.sync(HALL, invitation()).await;
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        until("the doubt to be settled", || {
            f.room(HALL).membership_doubt().is_none()
        })
        .await;
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert_eq!(asks.load(SeqCst), 1);
        assert_eq!(f.asked(), ["ask hall"]);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_real_invitation_in_doubt_is_recorded() {
        let f = account_in(&[HALL], |_| invited(HALL), |_| listing(&[])).await;
        // Kicked and invited again before the sync brought the join.
        f.sync(HALL, invitation()).await;
        until("the doubt to be settled", || {
            f.room(HALL).membership_doubt().is_none()
        })
        .await;
        assert_eq!(f.room(HALL).state(), RoomState::Invited);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn rooms_in_doubt_and_invitations_are_asked_about_after_a_restart() {
        // The homeserver cannot answer until the restart.
        let down = Arc::new(AtomicBool::new(true));
        let up = down.clone();
        let f = account_in(
            &[HALL, YARD],
            move |name| {
                if up.load(SeqCst) {
                    (500, json!({ "errcode": "M_UNKNOWN", "error": "down" }))
                } else if name == "hall" {
                    joined(HALL, "$j")
                } else {
                    joined(YARD, "$joined-elsewhere")
                }
            },
            |_| listing(&[HALL, YARD]),
        )
        .await;
        // The hall in doubt, and asked about in vain; the yard an
        // invitation.
        f.sync(HALL, invitation()).await;
        assert_eq!(
            f.room(HALL).membership_doubt(),
            Some(MembershipDoubt::default())
        );
        // Through the run's last question: one still to come could be asked
        // after the homeserver is back, and answered after the stop.
        until("the hall's run of questions", || {
            f.asked()
                .iter()
                .filter(|asked| *asked == "ask hall")
                .count()
                > DOUBT_RETRIES.len()
        })
        .await;
        let ticket = f.active.client.own_membership_ticket();
        assert!(
            f.room(YARD)
                .settle_own_membership(ticket, stripped_invitation(), || true)
                .await
                .unwrap()
        );
        assert_eq!(f.room(YARD).state(), RoomState::Invited);

        // The homeserver answers again, from the restart on. Whatever is
        // asked from here on, the account started again asks: the hall
        // only because its doubt was kept with it.
        down.store(false, SeqCst);
        f.log.lock().unwrap().clear();
        let f = f.restart().await;
        until("both rooms to be settled", || {
            f.room(HALL).membership_doubt().is_none() && f.room(YARD).state() == RoomState::Joined
        })
        .await;
        let mut asked = f.asked_of_rooms();
        asked.sort();
        assert_eq!(asked, ["ask hall", "ask yard"]);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_answer_that_comes_after_the_account_stopped_records_nothing() {
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        let f = account_in(
            &[HALL],
            move |_| {
                held.hold();
                joined(HALL, "$j")
            },
            |_| listing(&[HALL]),
        )
        .await;
        f.sync(HALL, invitation()).await;
        gate.reached().await;
        // The account stops while the answer is on its way; the answer comes
        // after, and goes nowhere: the doubt is kept with the room, and the
        // account started again asks.
        f.account.shutdown().await;
        gate.open();
        sleep(Duration::from_millis(300)).await;
        f.log.lock().unwrap().clear();
        let f = f.restart().await;
        until("the doubt to be settled", || {
            f.room(HALL).membership_doubt().is_none()
        })
        .await;
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert_eq!(f.asked_of_rooms(), ["ask hall"]);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_commands_answer_that_comes_after_the_account_stopped_records_nothing() {
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        let f = account_in(
            &[HALL],
            move |_| {
                held.hold();
                left(HALL, "leave", "$kick")
            },
            |_| listing(&[HALL]),
        )
        .await;
        // The UI's check of the room on screen runs as a command, not as one
        // of the account's tasks: stopping the account does not end it.
        let active = f.active.clone();
        let check = tokio::spawn(async move { active.check_room(&hall()).await });
        gate.reached().await;
        f.account.shutdown().await;
        gate.open();
        assert!(!check.await.unwrap().unwrap(), "nothing was recorded");
        let f = f.restart().await;
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        f.end().await;
    }

    /// Whether `task` is still under way after `wait`.
    async fn still_running<T>(task: &tokio::task::JoinHandle<T>, wait: Duration) -> bool {
        sleep(wait).await;
        !task.is_finished()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stopping_waits_for_a_recording_held_in_its_commit() {
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        let f = account_in(
            &[HALL],
            move |_| {
                held.hold();
                left(HALL, "leave", "$kick")
            },
            |_| listing(&[HALL]),
        )
        .await;
        // The check runs on a thread of its own, which it blocks while it
        // waits below: the test's runtime goes on meanwhile.
        let active = f.active.clone();
        let check = std::thread::spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async move { active.check_room(&hall()).await })
        });
        gate.reached().await;
        // The recording reads the room's actions under the store's lock, and
        // they are held from here: the answer comes, and the recording waits
        // in its commit for as long as they are.
        let (locked, is_locked) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let active = f.active.clone();
        let holding = std::thread::spawn(move || {
            let _actions = active.membership_actions.lock().unwrap();
            locked.send(()).unwrap();
            let _ = released.recv();
        });
        is_locked.recv().unwrap();
        gate.open();
        sleep(Duration::from_millis(500)).await;
        let account = f.account.clone();
        let stopping = tokio::spawn(async move { account.shutdown().await });
        assert!(
            still_running(
                &stopping,
                crate::account::STOP_PATIENCE + Duration::from_millis(500)
            )
            .await,
            "stopping waits for the recording"
        );
        release.send(()).unwrap();
        holding.join().unwrap();
        tokio::time::timeout(Duration::from_secs(10), stopping)
            .await
            .expect("stopping ends once the recording did")
            .unwrap();
        // Its thread or task ends a moment after the recording did.
        until("the check to end", || check.is_finished()).await;
        assert!(
            check.join().unwrap().unwrap(),
            "the recording admitted before the stop ends"
        );
        let f = f.restart().await;
        assert_eq!(f.room(HALL).state(), RoomState::Left);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stopping_waits_for_the_member_list_a_recording_reads() {
        // Left, then back in the room as the homeserver says, without its
        // own member event: the member list is read after the recording.
        let reads = AtomicUsize::new(0);
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        // Held only once the room was left here: a member list the account
        // asked for before, when it joined, is not the one this is about.
        let armed = Arc::new(AtomicBool::new(false));
        let holding = armed.clone();
        let f = account_with(
            &[HALL],
            move |_| {
                if reads.fetch_add(1, SeqCst) == 0 {
                    left(HALL, "leave", "$left")
                } else {
                    answer(json!({ "join": { HALL: {} } }))
                }
            },
            |_| listing(&[HALL]),
            move |received| {
                (received.path.ends_with("/members") && holding.load(SeqCst)).then(|| {
                    held.hold();
                    (200, json!({ "chunk": [member("join", "$back")] }))
                })
            },
        )
        .await;
        assert!(matches!(
            f.active.settle_membership(&f.room(HALL)).await.unwrap(),
            Settled::Recorded(RoomState::Joined, RoomState::Left)
        ));
        f.apart();
        armed.store(true, SeqCst);
        let active = f.active.clone();
        let room = f.room(HALL);
        let check = tokio::spawn(async move { active.settle_membership(&room).await });
        gate.reached().await;
        let account = f.account.clone();
        let stopping = tokio::spawn(async move { account.shutdown().await });
        assert!(
            still_running(&stopping, Duration::from_millis(500)).await,
            "stopping waits for the member list"
        );
        gate.open();
        stopping.await.unwrap();
        // Its thread or task ends a moment after the recording did.
        until("the check to end", || check.is_finished()).await;
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stopping_waits_for_a_leave_and_refuses_one_after() {
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        let f = account_with(
            &[HALL, YARD],
            |_| joined(HALL, "$j"),
            |_| listing(&[HALL, YARD]),
            move |received| {
                (received.method == "POST" && received.path.ends_with("/leave")).then(|| {
                    held.hold();
                    (200, json!({}))
                })
            },
        )
        .await;
        let active = f.active.clone();
        let leave = tokio::spawn(async move {
            active
                .leave(RoomParams {
                    room_id: HALL.to_owned(),
                })
                .await
        });
        until("the leave's request", || {
            gate.reached.load(SeqCst) || leave.is_finished()
        })
        .await;
        assert!(!leave.is_finished(), "the leave ended: {:?}", leave.await);
        let account = f.account.clone();
        let stopping = tokio::spawn(async move { account.shutdown().await });
        assert!(
            still_running(&stopping, Duration::from_millis(500)).await,
            "stopping waits for the leave"
        );
        gate.open();
        stopping.await.unwrap();
        // Its task ends a moment after the leave did.
        until("the leave to end", || leave.is_finished()).await;
        assert!(
            f.active
                .leave(RoomParams {
                    room_id: YARD.to_owned(),
                })
                .await
                .is_err(),
            "a leave after the account stopped is refused"
        );
        assert_eq!(
            f.log
                .lock()
                .unwrap()
                .iter()
                .filter(|line| line.ends_with("/leave"))
                .count(),
            1
        );
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_swept_invitation_is_asked_about_again_when_the_question_fails() {
        // Declined on another device, and the sync never tells.
        let reads = AtomicUsize::new(0);
        let f = account_in(
            &[HALL],
            move |_| {
                if reads.fetch_add(1, SeqCst) == 0 {
                    (502, json!({ "errcode": "M_UNKNOWN", "error": "down" }))
                } else {
                    left(HALL, "leave", "$declined")
                }
            },
            |_| listing(&[]),
        )
        .await;
        let ticket = f.active.client.own_membership_ticket();
        assert!(
            f.room(HALL)
                .settle_own_membership(ticket, stripped_invitation(), || true)
                .await
                .unwrap()
        );
        f.log.lock().unwrap().clear();
        f.active.sweep_memberships();
        until("the declined invitation to go", || {
            f.room(HALL).state() == RoomState::Left
        })
        .await;
        assert_eq!(f.asked(), ["ask hall", "ask hall"]);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_invitation_accepted_elsewhere_as_it_came_becomes_the_joined_room() {
        // The sync brings the invitation, and never the join.
        let f = account_in(
            &[HALL],
            |name| {
                if name == "hall" {
                    joined(HALL, "$j")
                } else {
                    joined(YARD, "$joined-elsewhere")
                }
            },
            |_| listing(&[HALL, YARD]),
        )
        .await;
        f.sync(YARD, invitation()).await;
        assert_eq!(f.room(YARD).state(), RoomState::Invited);
        until("the room to be joined", || {
            f.room(YARD).state() == RoomState::Joined
        })
        .await;
        assert_eq!(f.asked(), ["ask yard"]);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_invitation_that_stands_is_asked_about_once() {
        let f = account_in(&[HALL], |_| invited(YARD), |_| listing(&[HALL])).await;
        for _ in 0..3 {
            f.sync(YARD, invitation()).await;
            sleep(INVITED * 4).await;
        }
        assert_eq!(f.room(YARD).state(), RoomState::Invited);
        assert_eq!(f.asked(), ["ask yard"]);
        f.end().await;
    }

    /// An account with many open invitations asks about each, but not about
    /// all of them at once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn many_invitations_are_asked_about_a_few_at_a_time() {
        const GUESTS: usize = 20;
        let (now, most) = (AtomicUsize::new(0), Arc::new(AtomicUsize::new(0)));
        let asked = Arc::new(Mutex::new(BTreeSet::new()));
        let (seen, counted) = (asked.clone(), most.clone());
        let answers = move |received: &Received| {
            let guest = (0..GUESTS).map(|n| format!("guest{n}")).find(|name| {
                received.path.contains(&format!("{name}%3A"))
                    || received.path.contains(&format!("{name}:"))
            })?;
            if !received.path.contains("/state/m.room.member/") {
                return None;
            }
            counted.fetch_max(now.fetch_add(1, SeqCst) + 1, SeqCst);
            std::thread::sleep(Duration::from_millis(40));
            now.fetch_sub(1, SeqCst);
            seen.lock().unwrap().insert(guest);
            Some((
                200,
                json!({
                    "type": "m.room.member", "sender": "@frank:example.org", "state_key": ME,
                    "event_id": "$invite", "origin_server_ts": 5,
                    "content": { "membership": "invite" },
                }),
            ))
        };
        let f = account_with(&[HALL], |_| nothing(), |_| listing(&[HALL]), answers).await;
        for n in 0..GUESTS {
            f.sync(&format!("!guest{n}:example.org"), invitation())
                .await;
        }
        f.active.sweep_memberships();
        until("every invitation to be asked about", || {
            asked.lock().unwrap().len() == GUESTS
        })
        .await;
        let most = most.load(SeqCst);
        assert!(most <= INVITATIONS_AT_ONCE, "{most} at once");
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_join_answered_without_the_member_event_reads_the_member_list() {
        // Left, and back in the room as far as the homeserver says, but its
        // answer leaves out the account's own member event, and the
        // homeserver does not give it on its own either: the stored leave
        // would still say the account is not in the room.
        let reads = AtomicUsize::new(0);
        let f = account_in(
            &[HALL],
            move |_| {
                if reads.fetch_add(1, SeqCst) == 0 {
                    left(HALL, "leave", "$left")
                } else {
                    answer(json!({ "join": { HALL: {} } }))
                }
            },
            |_| listing(&[HALL]),
        )
        .await;
        assert!(matches!(
            f.active.settle_membership(&f.room(HALL)).await.unwrap(),
            Settled::Recorded(RoomState::Joined, RoomState::Left)
        ));
        assert_eq!(f.own_event_id(HALL).await.as_deref(), Some("$left"));
        f.apart();
        f.log.lock().unwrap().clear();
        assert!(matches!(
            f.active.settle_membership(&f.room(HALL)).await.unwrap(),
            Settled::Recorded(RoomState::Left, RoomState::Joined)
        ));
        let log = f.log.lock().unwrap().clone();
        assert!(log.iter().any(|line| line.contains("/members")), "{log:?}");
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_invitation_the_homeserver_lists_as_joined_is_asked_about() {
        // A store from before rooms in doubt were kept, or one whose sync
        // never brought the join: the room still shows as an invitation.
        let f = account_in(&[HALL], |_| joined(HALL, "$j"), |_| listing(&[HALL])).await;
        let ticket = f.active.client.own_membership_ticket();
        let invite = ServerMembership::Invited(vec![
            Raw::new(&json!({
                "type": "m.room.member",
                "sender": "@frank:example.org",
                "state_key": ME,
                "content": { "membership": "invite" },
            }))
            .unwrap()
            .cast_unchecked(),
        ]);
        assert!(
            f.room(HALL)
                .settle_own_membership(ticket, invite, || true)
                .await
                .unwrap()
        );
        assert_eq!(f.room(HALL).state(), RoomState::Invited);
        f.log.lock().unwrap().clear();
        assert_eq!(
            f.active.reconcile_joined_rooms().await.unwrap(),
            restored(1)
        );
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert_eq!(f.asked(), ["joined_rooms", "ask hall"]);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_room_in_doubt_is_asked_about_a_few_times_and_no_more() {
        let f = account_in(
            &[HALL],
            |_| (500, json!({ "errcode": "M_UNKNOWN", "error": "down" })),
            |_| listing(&[HALL]),
        )
        .await;
        f.sync(HALL, invitation()).await;
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        until("four questions", || f.asked().len() >= 4).await;
        sleep(Duration::from_millis(500)).await;
        // Once, and again after each of the waits; the doubt stays, with the
        // room as the join left it.
        assert_eq!(f.asked(), ["ask hall"; 4]);
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert!(f.room(HALL).membership_doubt().is_some());

        // A comparison asks about a room in doubt whatever the list says.
        f.active.reconcile_joined_rooms().await.unwrap();
        assert_eq!(f.asked().len(), 6, "{:?}", f.asked());
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_room_in_doubt_has_one_run_of_questions_whoever_starts_it() {
        // The run's first question is held until the sweeps below have
        // come: under load, the sync could otherwise return only after the
        // whole run had ended, and a sweep after it is a new run.
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        let f = account_in(
            &[HALL],
            move |_| {
                held.hold();
                (500, json!({ "errcode": "M_UNKNOWN", "error": "down" }))
            },
            |_| listing(&[HALL]),
        )
        .await;
        f.sync(HALL, invitation()).await;
        assert!(f.room(HALL).membership_doubt().is_some());
        gate.reached().await;
        // The account comes back online while the doubt's run is on.
        f.active.sweep_memberships();
        f.active.sweep_memberships();
        // Let go at once: a second run would ask between this run's waits.
        gate.open();
        until("four questions", || f.asked().len() >= 4).await;
        sleep(Duration::from_millis(500)).await;
        assert_eq!(f.asked(), ["ask hall"; 4]);
        f.end().await;
    }

    /// The question about a room in doubt reads the account's own member
    /// event, which is then not read a second time for the room to know it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_room_in_doubt_has_the_accounts_own_event_read_once() {
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        let f = account_in(
            &[HALL],
            move |_| {
                held.hold();
                joined(HALL, "$j")
            },
            |_| listing(&[HALL]),
        )
        .await;
        f.sync(HALL, invitation()).await;
        let room = f.room(HALL);
        assert!(!f.active.own_membership_known(&room).await);
        // As a sync's word of the room has it done, while the question is on
        // its way.
        gate.reached().await;
        let (active, asked_about) = (f.active.clone(), room.clone());
        let completing =
            tokio::spawn(async move { active.complete_own_membership(&asked_about).await });
        sleep(Duration::from_millis(300)).await;
        gate.open();
        completing.await.unwrap();
        until("the doubt to be settled", || {
            room.membership_doubt().is_none()
        })
        .await;
        assert!(f.active.own_membership_known(&room).await);
        assert_eq!(f.asked(), ["ask hall"]);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_refused_command_has_the_room_checked_at_once() {
        // Typing in a room the account was banned from, unknown to the sync:
        // the homeserver refuses it.
        let f = account_in(&[HALL], |_| left(HALL, "ban", "$ban"), |_| listing(&[])).await;
        let typing = || {
            dirac_protocol::Request::RoomSetTyping(TypingParams {
                room_id: HALL.to_owned(),
                typing: true,
            })
        };
        ask(&f.account, typing()).await;
        until("the room to be banned", || {
            f.room(HALL).state() == RoomState::Banned
        })
        .await;
        assert_eq!(
            f.asked()
                .into_iter()
                .filter(|line| !line.contains("/typing/"))
                .collect::<Vec<_>>(),
            ["ask hall"]
        );
        f.end().await;
    }

    /// Sends a command the way the UI does, and waits for its answer.
    async fn ask(account: &crate::AccountBackend, request: dirac_protocol::Request) {
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        let conn = crate::Connection::new(Arc::new(move |down| {
            let _ = sent.send(down);
        }));
        account.request(&conn, 1, request, None, None);
        tokio::time::timeout(Duration::from_secs(10), received.recv())
            .await
            .expect("an answer")
            .expect("an answer");
    }

    /// Waits until no question about a room is under way.
    async fn until_checked(f: &Fixture) {
        until("the questions to end", || {
            f.active
                .membership_checks
                .lock()
                .unwrap()
                .running
                .is_empty()
        })
        .await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn refusals_in_a_row_ask_about_the_room_once_at_a_time() {
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        let f = account_in(
            &[HALL],
            move |_| {
                held.hold();
                joined(HALL, "$j")
            },
            |_| listing(&[HALL]),
        )
        .await;
        f.active.check_in_background(&hall());
        gate.reached().await;
        f.active.check_in_background(&hall());
        f.active.check_in_background(&hall());
        gate.open();
        until_checked(&f).await;
        assert_eq!(f.asked(), ["ask hall"]);
        // Once it is done, and a while after it began, the next refusal
        // checks again.
        f.apart();
        f.active.check_in_background(&hall());
        until("a second question", || f.asked().len() == 2).await;
        assert_eq!(f.asked(), ["ask hall", "ask hall"]);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn one_question_about_a_room_at_a_time_whatever_starts_it() {
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        let f = account_in(
            &[HALL],
            move |_| {
                held.hold();
                joined(HALL, "$j")
            },
            |_| listing(&[]),
        )
        .await;
        // A refused command has the room checked, and the homeserver takes
        // longer to answer than a check is apart from the next.
        f.active.check_in_background(&hall());
        gate.reached().await;
        f.apart();
        // The UI's check, a pass, another refusal and a doubt ask nothing
        // meanwhile; the pass leaves the room for later.
        assert!(!f.active.check_room(&hall()).await.unwrap());
        assert_eq!(
            f.active.reconcile_joined_rooms().await.unwrap(),
            deferred(1)
        );
        f.active.check_in_background(&hall());
        f.sync(HALL, invitation()).await;
        sleep(Duration::from_millis(100)).await;
        assert_eq!(f.asked(), ["ask hall", "joined_rooms"]);
        gate.open();
        until_checked(&f).await;
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_room_is_checked_at_most_once_in_an_interval_unless_in_doubt() {
        // The homeserver refuses typing for a reason of its own: the account
        // is in the room.
        let f = account_in(&[HALL], |_| joined(HALL, "$j"), |_| listing(&[])).await;
        let typing = || {
            dirac_protocol::Request::RoomSetTyping(TypingParams {
                room_id: HALL.to_owned(),
                typing: true,
            })
        };
        let asked = || {
            f.asked()
                .into_iter()
                .filter(|line| !line.contains("/typing/"))
                .collect::<Vec<_>>()
        };
        // The first refusal has the room checked.
        ask(&f.account, typing()).await;
        until("a question", || !asked().is_empty()).await;
        until_checked(&f).await;
        // The next ones, soon after, do not.
        for _ in 0..2 {
            ask(&f.account, typing()).await;
            sleep(Duration::from_millis(50)).await;
        }
        // Nor does the UI's check, nor a pass, ask so soon after: the pass
        // leaves the room to the next, urgent one.
        assert!(!f.active.check_room(&hall()).await.unwrap());
        assert_eq!(
            f.active.reconcile_joined_rooms().await.unwrap(),
            deferred(1)
        );
        assert_eq!(asked(), ["ask hall", "joined_rooms"]);
        // A doubt does.
        f.sync(HALL, invitation()).await;
        until("the doubt to be settled", || {
            f.room(HALL).membership_doubt().is_none()
        })
        .await;
        assert_eq!(asked(), ["ask hall", "joined_rooms", "ask hall"]);
        // A while after the last question began, the room may be checked
        // again.
        until_checked(&f).await;
        f.apart();
        assert!(!f.active.check_room(&hall()).await.unwrap());
        assert_eq!(
            asked(),
            ["ask hall", "joined_rooms", "ask hall", "ask hall"]
        );
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_invitation_asked_about_in_vain_is_asked_again_when_the_account_is_back() {
        // The homeserver cannot answer the first question.
        let questions = Arc::new(AtomicUsize::new(0));
        let counted = questions.clone();
        let f = account_in(
            &[HALL],
            move |_| {
                if counted.fetch_add(1, SeqCst) == 0 {
                    (502, json!({ "errcode": "M_UNKNOWN", "error": "away" }))
                } else {
                    joined(HALL, "$j")
                }
            },
            |_| listing(&[HALL]),
        )
        .await;
        // The store shows an invitation the homeserver has as joined.
        let ticket = f.active.client.own_membership_ticket();
        assert!(
            f.room(HALL)
                .settle_own_membership(ticket, stripped_invitation(), || true)
                .await
                .unwrap()
        );
        f.active.membership_checks.lock().unwrap().apart = Duration::from_secs(60);
        // Asked about at startup, in vain; within the interval, the UI's
        // check asks nothing.
        assert!(f.active.check_room(&hall()).await.is_err());
        assert!(!f.active.check_room(&hall()).await.unwrap());
        assert_eq!(f.asked(), ["ask hall"]);
        // Back online, the invitation is asked about again at once.
        f.active.sweep_memberships();
        until("the invitation to be settled", || {
            f.room(HALL).state() == RoomState::Joined
        })
        .await;
        let asked = f.asked();
        assert!(
            asked.len() >= 2 && asked.iter().all(|line| line == "ask hall"),
            "{asked:?}"
        );
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_invitation_swept_after_another_question_settled_it_is_not_asked_about_again() {
        let f = account_in(&[HALL], |_| joined(HALL, "$j"), |_| listing(&[HALL])).await;
        let ticket = f.active.client.own_membership_ticket();
        assert!(
            f.room(HALL)
                .settle_own_membership(ticket, stripped_invitation(), || true)
                .await
                .unwrap()
        );
        // A sweep lists the invitation; before its question may start, the
        // room's own check asks and settles it.
        let room = f.room(HALL);
        assert!(f.active.check_room(&hall()).await.unwrap());
        assert_eq!(room.state(), RoomState::Joined);
        assert!(matches!(
            f.active.settle(&room, true, false).await.unwrap(),
            Settled::NotAsked
        ));
        assert_eq!(f.asked(), ["ask hall"]);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_limited_question_holds_back_every_question_until_the_time_given() {
        let reads = AtomicUsize::new(0);
        let f = account_in(
            &[HALL, YARD],
            move |_| {
                if reads.fetch_add(1, SeqCst) == 0 {
                    (
                        429,
                        json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "slow down", "retry_after_ms": 1500 }),
                    )
                } else {
                    joined(YARD, "$j")
                }
            },
            |_| listing(&[]),
        )
        .await;
        let yard = RoomId::parse(YARD).unwrap();
        let started = Instant::now();
        let delay = Duration::from_millis(1500);
        f.active.checks().clock = Some(started);
        f.active.check_room(&hall()).await.unwrap_err();
        assert_eq!(f.active.checks().limited_for(), delay);
        // Past the interval between two questions, but not the time given:
        // neither another room, nor a pass, nor a doubt is asked about.
        f.active.checks().clock = Some(started + delay - Duration::from_millis(1));
        assert!(!f.active.check_room(&yard).await.unwrap());
        assert_eq!(
            f.active.reconcile_joined_rooms().await.unwrap(),
            Pass {
                held_back: true,
                ..Pass::default()
            }
        );
        assert_eq!(
            f.active.settle(&f.room(YARD), false, true).await.unwrap(),
            Settled::NotAsked
        );
        assert_eq!(f.asked(), ["ask hall"]);
        f.active.checks().clock = Some(started + delay);
        assert!(!f.active.check_room(&yard).await.unwrap());
        assert_eq!(f.asked(), ["ask hall", "ask yard"]);
        f.end().await;

        // A list limited without a time holds back questions for an
        // interval.
        let f = account_in(
            &[HALL],
            |_| joined(HALL, "$j"),
            |_| {
                (
                    429,
                    json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "slow down" }),
                )
            },
        )
        .await;
        let started = Instant::now();
        f.active.checks().clock = Some(started);
        f.active.reconcile_joined_rooms().await.unwrap_err();
        assert_eq!(f.active.checks().limited_for(), APART_HERE);
        assert!(!f.active.check_room(&hall()).await.unwrap());
        assert_eq!(f.asked(), ["joined_rooms"]);
        f.active.checks().clock = Some(started + APART_HERE);
        assert!(!f.active.check_room(&hall()).await.unwrap());
        assert_eq!(f.asked(), ["joined_rooms", "ask hall"]);
        f.end().await;
    }

    #[test]
    fn no_question_starts_while_the_account_is_offline() {
        let hall = hall();
        let mut checks = Checks::default();
        assert!(!checks.begin(&hall, true, true));
        assert!(checks.running.is_empty() && checks.last.is_empty());
        assert!(checks.begin(&hall, false, false));
        // One at a time, in doubt or not.
        assert!(!checks.begin(&hall, false, true));
        checks.running.clear();
        // Within `apart` of the last, only a doubt.
        assert!(!checks.begin(&hall, false, false));
        assert!(checks.begin(&hall, false, true));
    }

    #[test]
    fn rooms_in_doubt_are_swept_when_the_account_comes_back_online() {
        let mut offline = false;
        assert!(!back_online(&mut offline, &SyncState::Running));
        assert!(!back_online(&mut offline, &SyncState::Offline));
        assert!(back_online(&mut offline, &SyncState::Running));
        assert!(!back_online(&mut offline, &SyncState::Running));
        assert!(!back_online(&mut offline, &SyncState::Idle));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn checking_membership_is_a_command() {
        let f = account_in(&[HALL], |_| left(HALL, "ban", "$ban"), |_| listing(&[])).await;
        let request = dirac_protocol::Request::RoomCheckMembership(RoomParams {
            room_id: HALL.to_owned(),
        });
        assert_eq!(room_of(&request), None, "the check is not checked again");
        ask(&f.account, request).await;
        assert_eq!(f.room(HALL).state(), RoomState::Banned);
        f.end().await;
    }

    /// `/converttodm` reads the member list with `raw.request`, from the
    /// homeserver: a list that takes long and then fails is waited for and
    /// fails the command, and nothing local stands in for it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_member_list_held_back_and_then_refused_fails_the_request() {
        let (account, active, dir, _) = signed_in(|received: &Received| {
            received.path.ends_with("/members").then(|| {
                // Runs on a thread of the test's own runtime.
                std::thread::sleep(Duration::from_millis(800));
                (
                    500,
                    json!({ "errcode": "M_UNKNOWN", "error": "members are not ready" }),
                )
            })
        })
        .await;
        let started = std::time::Instant::now();
        let error = active
            .raw_request(RawRequestParams {
                method: "GET".to_owned(),
                path: "/_matrix/client/v3/rooms/%21hall%3Aexample.org/members".to_owned(),
                query: None,
                body: None,
            })
            .await
            .expect_err("the member list failed");
        assert!(started.elapsed() >= Duration::from_millis(800));
        assert_eq!(error.matrix.as_ref().map(|m| m.status), Some(500));
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_room_of_a_command_is_found() {
        let raw = |path: &str| {
            room_of(&dirac_protocol::Request::RawRequest(RawRequestParams {
                method: "GET".to_owned(),
                path: path.to_owned(),
                query: None,
                body: None,
            }))
        };
        assert_eq!(
            raw("/_matrix/client/v3/rooms/%21hall%3Aexample.org/members").as_deref(),
            Some(RoomId::parse(HALL).unwrap().as_ref())
        );
        assert_eq!(
            raw("/_matrix/client/v3/rooms/!hall:example.org/send/m.room.message/1").as_deref(),
            Some(RoomId::parse(HALL).unwrap().as_ref())
        );
        assert_eq!(raw("/_matrix/client/v3/joined_rooms"), None);
    }

    #[test]
    fn only_a_forbidden_refusal_starts_a_check() {
        let error = |errcode: &str, status: u16| BackendError {
            code: dirac_protocol::ErrorCode::Matrix,
            message: String::new(),
            matrix: Some(dirac_protocol::MatrixErrorInfo {
                errcode: errcode.to_owned(),
                status,
                retry_after_ms: None,
            }),
        };
        assert!(may_mean_removed(&error("M_FORBIDDEN", 403)));
        assert!(!may_mean_removed(&error("M_NOT_FOUND", 404)));
        assert!(!may_mean_removed(&error("M_LIMIT_EXCEEDED", 429)));
        assert!(!may_mean_removed(&BackendError::internal("broken")));
    }
}
