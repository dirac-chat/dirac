//! Presence: the `presence` and `ownPresence` streams.
//!
//! Presence does not come with simplified sliding sync, so the backend asks
//! the homeserver about one user at a time (`GET /presence/{userId}/status`).
//! It asks only while a UI shows presence: the subscriptions of the
//! `presence` stream are the demand, and without one nothing is sent. Every
//! UI of the account shares one schedule:
//!
//! - **Filling**: users never asked about yet are asked about at most
//!   [`FILL`] times a second, the users shown first (a profile, the rows of a
//!   list in view), then the members of the open lists, recent senders
//!   first and then by power.
//! - **Rechecking**: users still shown are asked about again at most
//!   [`RECHECK`] times a minute, the ones last seen online or idle first, so
//!   that the list sees them leave, and the longest unchecked next.
//!
//! Checks of every kind together never exceed [`FILL`] a second.
//!
//! A homeserver that limits the checks (429) pauses the schedule for as long
//! as it says; failures back off. A request that fails never turns a known
//! state into a guess: the last answer stays, marked `stale`.
//!
//! The account's own presence follows the windows that show it (`ownPresence`
//! subscriptions): online while one is in use, unavailable while all are
//! idle, offline once none is visible. Synapse marks a device offline about
//! half a minute after it last heard from it outside a classic `/sync`, and
//! simplified sliding sync is not one, so the state is told again every
//! [`HEARTBEAT`] while it is not offline. The sliding sync carries the same
//! state, for homeservers that read it there (Tuwunel).

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};

use dirac_protocol::{
    BackendError, KeyedOp,
    presence::{Activity, OwnPresence, PresenceParams, PresenceState, UserPresence},
};
use futures_util::{FutureExt, future::Either};
use matrix_sdk::{
    Client, Room, RoomMemberships,
    config::RequestConfig,
    executor::spawn,
    ruma::{
        MilliSecondsSinceUnixEpoch, OwnedUserId, UserId,
        api::client::presence::{get_presence, set_presence},
        presence::PresenceState as SdkPresence,
        time::Instant,
    },
    sleep::sleep,
    sync::RoomUpdate,
};
use tokio::sync::{Notify, broadcast};

use super::Active;
use crate::{conn::Emitter, error::IntoBackendError};

/// How many checks may be sent in a second, of every kind: users never
/// asked about, users asked about again, and the account's own.
pub(crate) const FILL: Pace = Pace {
    max: 5,
    per: Duration::from_secs(1),
    // Evenly spread, with room for the network to bunch them up a little:
    // a homeserver never sees more than five in a second.
    gap: Duration::from_millis(220),
};
/// How many users already known may be asked about again in a minute.
pub(crate) const RECHECK: Pace = Pace {
    max: 6,
    per: Duration::from_secs(60),
    gap: Duration::ZERO,
};
/// Checks under way at once.
const IN_FLIGHT: usize = 2;
/// How long one check may take.
const CHECK_TIMEOUT: Duration = Duration::from_secs(20);
/// How long after its last answer a user shown is due again, by what that
/// answer said.
const DUE_ACTIVE: Duration = Duration::from_secs(30);
const DUE_OFFLINE: Duration = Duration::from_secs(2 * 60);
const DUE_UNKNOWN: Duration = Duration::from_secs(10 * 60);
/// How many users' answers are kept, those no list wants first to go.
const KEPT: usize = 10_000;
/// How long the schedule pauses after the first failure that is not the
/// user's, doubling up to [`MOST_BACKOFF`].
const FIRST_BACKOFF: Duration = Duration::from_secs(5);
const MOST_BACKOFF: Duration = Duration::from_secs(5 * 60);
/// How long a 429 without a time pauses the schedule.
const LIMITED: Duration = Duration::from_secs(30);
/// How long a homeserver's own limit may pause it at most.
const MOST_LIMITED: Duration = Duration::from_secs(15 * 60);
/// How many of a room's latest events name the senders asked about first.
const RECENT_EVENTS: usize = 100;
/// How often an open list reads its room's members again, at most.
const ROSTER_EVERY: Duration = Duration::from_secs(10);

/// The account's own presence is told again this often while it is not
/// offline (Synapse forgets a device it has not heard from in 30 s).
pub(crate) const HEARTBEAT: Duration = Duration::from_secs(25);
/// How long a window counts as idle before the account is unavailable is
/// the UI's to decide; this is how long a change of windows waits before it
/// is told, so that a window replacing another tells nothing in between.
const OWN_SETTLE: Duration = Duration::from_millis(500);

/// At most `max` events in any span of `per`, and at least `gap` apart.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Pace {
    pub max: usize,
    pub per: Duration,
    pub gap: Duration,
}

/// When events happened, to keep them to a [`Pace`].
#[derive(Default)]
struct Window(VecDeque<Instant>);

impl Window {
    /// When the next event may happen: `now` if it may now.
    fn free_at(&mut self, pace: Pace, now: Instant) -> Instant {
        while self
            .0
            .front()
            .is_some_and(|at| now.saturating_duration_since(*at) >= pace.per)
        {
            self.0.pop_front();
        }
        let spaced = self
            .0
            .back()
            .map_or(now, |last| (*last + pace.gap).max(now));
        if self.0.len() < pace.max {
            spaced
        } else {
            spaced.max(self.0[self.0.len() - pace.max] + pace.per)
        }
    }

    fn record(&mut self, at: Instant) {
        self.0.push_back(at);
    }
}

/// One user's presence as last answered.
#[derive(Clone, Debug)]
struct Known {
    presence: PresenceState,
    status_msg: Option<String>,
    currently_active: bool,
    last_active_ts: Option<u64>,
    checked_ts: u64,
}

#[derive(Default)]
struct Entry {
    known: Option<Known>,
    /// When the last answer came.
    answered: Option<Instant>,
    /// The last attempt failed for this user alone, so many times in a row;
    /// it is not tried again before `retry`.
    failures: u32,
    retry: Option<Instant>,
    /// The last attempt failed, whatever the reason.
    stale: bool,
    /// When a list last wanted the user, to drop the least wanted first.
    used: u64,
}

impl Entry {
    fn due(&self) -> Option<Instant> {
        let answered = self.answered?;
        let after = match self.known.as_ref().map(|k| k.presence) {
            Some(PresenceState::Online | PresenceState::Unavailable) => DUE_ACTIVE,
            Some(PresenceState::Offline) => DUE_OFFLINE,
            _ => DUE_UNKNOWN,
        };
        let due = answered + after;
        Some(self.retry.map_or(due, |retry| retry.max(due)))
    }

    fn active(&self) -> bool {
        matches!(
            self.known.as_ref().map(|k| k.presence),
            Some(PresenceState::Online | PresenceState::Unavailable)
        )
    }
}

/// What one subscription wants.
struct Demand {
    shown: Vec<OwnedUserId>,
    roster: Vec<OwnedUserId>,
}

#[derive(Default)]
struct Schedule {
    entries: HashMap<OwnedUserId, Entry>,
    /// By subscription, oldest first; a profile opened last is a later one.
    demands: Vec<(u64, Demand)>,
    next_demand: u64,
    in_flight: HashSet<OwnedUserId>,
    /// Every check sent, held to [`FILL`].
    fill: Window,
    /// Checks of users asked about before, also held to [`RECHECK`].
    recheck: Window,
    /// Nothing is asked before this: the homeserver limited us, or failed.
    paused_until: Option<Instant>,
    failures: u32,
    /// The homeserver keeps no presence: nothing is asked again.
    disabled: bool,
    /// Until when checks wait for the account's own state to be told.
    hold_until: Option<Instant>,
    uses: u64,
}

/// What the schedule does next.
#[derive(Debug, PartialEq)]
enum Next {
    Check(OwnedUserId, Kind),
    /// Read the account's own presence back first.
    Probe,
    /// Nothing before then, unless something changes.
    Until(Instant),
    /// Nothing until something changes.
    Idle,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Fill,
    Recheck,
}

impl Schedule {
    fn wanted(&self) -> impl Iterator<Item = (&OwnedUserId, bool)> {
        // The latest subscription first: a profile just opened goes before
        // the list behind it.
        let shown = self
            .demands
            .iter()
            .rev()
            .flat_map(|(_, d)| d.shown.iter().map(|u| (u, true)));
        let roster = self
            .demands
            .iter()
            .rev()
            .flat_map(|(_, d)| d.roster.iter().map(|u| (u, false)));
        shown.chain(roster)
    }

    fn next(&mut self, now: Instant, own: OwnView) -> Next {
        if self.disabled || self.demands.is_empty() {
            return Next::Idle;
        }
        if own.hold {
            let until = *self.hold_until.get_or_insert(now + OWN_HOLD);
            if until > now {
                return Next::Until(until.min(now + Duration::from_millis(250)));
            }
        }
        if let Some(until) = self.paused_until {
            if until > now {
                return Next::Until(until);
            }
            self.paused_until = None;
        }
        if self.in_flight.len() >= IN_FLIGHT {
            return Next::Idle;
        }
        if own.probe {
            let free = self.fill.free_at(FILL, now);
            if free > now {
                return Next::Until(free);
            }
            return Next::Probe;
        }

        let mut fill = None;
        let mut recheck: Option<(OwnedUserId, bool, Instant)> = None;
        let mut later: Option<Instant> = None;
        let mut seen = HashSet::new();
        for (user, shown) in self.wanted() {
            if !seen.insert(user) || self.in_flight.contains(user) {
                continue;
            }
            let entry = self.entries.get(user);
            let retry = entry.and_then(|e| e.retry).filter(|at| *at > now);
            match entry.and_then(|e| e.answered.map(|_| e)) {
                None => {
                    if let Some(retry) = retry {
                        later = Some(later.map_or(retry, |l| l.min(retry)));
                    } else if fill.is_none() {
                        fill = Some(user.clone());
                    }
                }
                Some(entry) if shown => {
                    let due = entry.due().expect("answered");
                    if due > now {
                        later = Some(later.map_or(due, |l| l.min(due)));
                        continue;
                    }
                    let better = match recheck {
                        None => true,
                        Some((_, active, at)) => {
                            (entry.active(), std::cmp::Reverse(due))
                                > (active, std::cmp::Reverse(at))
                        }
                    };
                    if better {
                        recheck = Some((user.clone(), entry.active(), due));
                    }
                }
                Some(_) => {}
            }
        }

        let mut wait = later;
        if let Some(user) = fill {
            let free = self.fill.free_at(FILL, now);
            if free <= now {
                return Next::Check(user, Kind::Fill);
            }
            wait = Some(wait.map_or(free, |w| w.min(free)));
        }
        if let Some((user, ..)) = recheck {
            let free = self
                .recheck
                .free_at(RECHECK, now)
                .max(self.fill.free_at(FILL, now));
            if free <= now {
                return Next::Check(user, Kind::Recheck);
            }
            wait = Some(wait.map_or(free, |w| w.min(free)));
        }
        wait.map_or(Next::Idle, Next::Until)
    }

    fn sent(&mut self, user: &UserId, kind: Kind, now: Instant) {
        self.in_flight.insert(user.to_owned());
        self.fill.record(now);
        if kind == Kind::Recheck {
            self.recheck.record(now);
        }
    }

    /// Records the answer about `user`, and returns what the streams show
    /// now if it changed.
    fn answered(&mut self, user: &UserId, outcome: Outcome, now: Instant) -> Option<UserPresence> {
        self.in_flight.remove(user);
        let entry = self.entries.entry(user.to_owned()).or_default();
        let before = entry.known.clone().map(|k| (k, entry.stale));
        match outcome {
            Outcome::Known(known) => {
                entry.known = Some(known);
                entry.answered = Some(now);
                entry.failures = 0;
                entry.retry = None;
                entry.stale = false;
                self.failures = 0;
            }
            Outcome::UserFailed => {
                entry.failures = entry.failures.saturating_add(1);
                entry.retry = Some(now + backoff(entry.failures, Duration::from_secs(30)));
                entry.stale = entry.known.is_some();
            }
            Outcome::Limited(pause) => {
                entry.stale = entry.known.is_some();
                self.paused_until = Some(now + pause.min(MOST_LIMITED));
            }
            Outcome::Failed => {
                entry.stale = entry.known.is_some();
                self.failures = self.failures.saturating_add(1);
                self.paused_until = Some(now + backoff(self.failures, FIRST_BACKOFF));
            }
            Outcome::Disabled => {
                self.disabled = true;
            }
        }
        let after = entry.known.clone().map(|k| (k, entry.stale));
        let changed = match (&before, &after) {
            (None, None) => false,
            (Some((a, sa)), Some((b, sb))) => {
                sa != sb
                    || a.presence != b.presence
                    || a.status_msg != b.status_msg
                    || a.currently_active != b.currently_active
                    || a.last_active_ts != b.last_active_ts
            }
            _ => true,
        };
        changed.then(|| shown(user, entry)).flatten()
    }

    /// Records what the account just told its homeserver about itself, so
    /// that a list showing the account follows at once instead of at its
    /// next check. A check of the account under way stays under way.
    fn told(&mut self, user: &UserId, known: Known, now: Instant) -> Option<UserPresence> {
        let in_flight = self.in_flight.contains(user);
        let changed = self.answered(user, Outcome::Known(known), now);
        if in_flight {
            self.in_flight.insert(user.to_owned());
        }
        changed
    }

    /// Drops the answers about users nobody wants once there are too many.
    fn trim(&mut self) {
        if self.entries.len() <= KEPT {
            return;
        }
        let wanted: HashSet<OwnedUserId> = self.wanted().map(|(u, _)| u.clone()).collect();
        let mut unwanted: Vec<(u64, OwnedUserId)> = self
            .entries
            .iter()
            .filter(|(u, _)| !wanted.contains(*u) && !self.in_flight.contains(*u))
            .map(|(u, e)| (e.used, u.clone()))
            .collect();
        unwanted.sort();
        let excess = self.entries.len() - KEPT;
        for (_, user) in unwanted.into_iter().take(excess) {
            self.entries.remove(&user);
        }
    }
}

fn shown(user: &UserId, entry: &Entry) -> Option<UserPresence> {
    let known = entry.known.as_ref()?;
    Some(UserPresence {
        user_id: user.to_string(),
        presence: known.presence,
        status_msg: known.status_msg.clone(),
        currently_active: known.currently_active,
        last_active_ts: known.last_active_ts,
        checked_ts: known.checked_ts,
        stale: entry.stale,
    })
}

/// `first`, doubled for each failure after the first, with up to a fifth
/// more or less so that clients that failed together do not come back
/// together.
fn backoff(failures: u32, first: Duration) -> Duration {
    let doubled = first.saturating_mul(1 << failures.saturating_sub(1).min(16));
    let base = doubled.min(MOST_BACKOFF.max(first));
    let jitter = (random_u32() % 41) as f64 / 100.0 - 0.2;
    base.mul_f64(1.0 + jitter)
}

fn random_u32() -> u32 {
    // Not for anything secret: spreads retries.
    let id = crate::util::random_id();
    id.bytes()
        .fold(0u32, |acc, b| acc.wrapping_mul(31).wrapping_add(b as u32))
}

/// What one check came to.
#[derive(Debug)]
enum Outcome {
    Known(Known),
    /// Something about this user alone: tried again later.
    UserFailed,
    /// The homeserver limits us: nothing is asked for this long.
    Limited(Duration),
    /// The homeserver or the network failed: the schedule backs off.
    Failed,
    /// The homeserver keeps no presence.
    Disabled,
}

fn state_of(state: &SdkPresence) -> PresenceState {
    match state {
        SdkPresence::Online => PresenceState::Online,
        SdkPresence::Unavailable => PresenceState::Unavailable,
        SdkPresence::Offline => PresenceState::Offline,
        // Busy (MSC3026) shows as away from the keyboard, as v1.9.x showed it.
        other if other.as_str().ends_with("busy") => PresenceState::Unavailable,
        _ => PresenceState::Unknown,
    }
}

fn now_ms() -> u64 {
    u64::from(MilliSecondsSinceUnixEpoch::now().0)
}

fn known_of(response: get_presence::v3::Response) -> Known {
    let checked_ts = now_ms();
    #[allow(deprecated)]
    let status_msg = response.status_msg.filter(|s| !s.is_empty());
    Known {
        presence: state_of(&response.presence),
        status_msg,
        #[allow(deprecated)]
        currently_active: response.currently_active.unwrap_or(false),
        last_active_ts: response
            .last_active_ago
            .map(|ago| checked_ts.saturating_sub(ago.as_millis().min(u64::MAX as u128) as u64)),
        checked_ts,
    }
}

/// No presence for the user, as far as the account may know: Continuwuity's
/// 404 for someone who never set any, Synapse's 403 for someone the account
/// shares no room with.
fn nothing_known() -> Known {
    Known {
        presence: PresenceState::Unknown,
        status_msg: None,
        currently_active: false,
        last_active_ts: None,
        checked_ts: now_ms(),
    }
}

/// What a failed request means for the schedule.
fn outcome_of_error(error: BackendError) -> Outcome {
    let Some(matrix) = error.matrix else {
        return Outcome::Failed;
    };
    match (matrix.status, matrix.errcode.as_str()) {
        (429, _) => Outcome::Limited(
            matrix
                .retry_after_ms
                .map_or(LIMITED, |ms| Duration::from_millis(ms.max(1000).into())),
        ),
        // Tuwunel and Continuwuity with presence off.
        (403, _) if error.message.contains("disabled") => Outcome::Disabled,
        (404, _) | (403, _) => Outcome::Known(nothing_known()),
        (400, _) => Outcome::UserFailed,
        _ => Outcome::Failed,
    }
}

fn at_once() -> RequestConfig {
    RequestConfig::default()
        .disable_retry()
        .timeout(CHECK_TIMEOUT)
}

async fn fetch(client: &Client, user: &UserId) -> Result<get_presence::v3::Response, BackendError> {
    client
        .send(get_presence::v3::Request::new(user.to_owned()))
        .with_request_config(at_once())
        .await
        .map_err(IntoBackendError::into_backend_error)
}

/// Where reading the account's own presence back stands. Whichever comes
/// first does it: telling the account's state, or the first check of a
/// list. Checks wait while it is under way, and for a moment while a visible
/// window's state is about to be told, so that a homeserver without
/// presence costs no check of anyone else.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum Probe {
    #[default]
    NotDone,
    InFlight,
    Done,
}

/// How long checks wait for a visible window's state to be told before
/// the first one goes out.
const OWN_HOLD: Duration = Duration::from_secs(5);

/// What the schedule needs to know of the account's own presence.
#[derive(Clone, Copy, Debug, Default)]
struct OwnView {
    /// The first check is to read the account's own presence back.
    probe: bool,
    /// Checks wait for the account's own state.
    hold: bool,
}

/// The account's own presence, as the windows that show it want it.
#[derive(Default)]
struct Own {
    windows: HashMap<u64, Activity>,
    next_window: u64,
    /// What the homeserver was last told, and when.
    told: Option<(PresenceState, Instant)>,
    /// The account's status message as the homeserver had it, so that
    /// telling the state again keeps it.
    status_msg: Option<String>,
    status_read: bool,
    /// Reading the account's own presence back, once, to find a homeserver
    /// that keeps none.
    probe: Probe,
    paused_until: Option<Instant>,
    failures: u32,
}

impl Own {
    fn wanted(&self) -> PresenceState {
        if self.windows.values().any(|a| *a == Activity::Active) {
            PresenceState::Online
        } else if !self.windows.is_empty() {
            PresenceState::Unavailable
        } else {
            PresenceState::Offline
        }
    }
}

/// The presence of one account: the schedule of checks and its own state.
pub(crate) struct Presence {
    schedule: Mutex<Schedule>,
    wake: Notify,
    answers: broadcast::Sender<UserPresence>,
    own: Mutex<Own>,
    own_wake: Notify,
    own_shown: tokio::sync::watch::Sender<OwnPresence>,
}

impl Default for Presence {
    fn default() -> Self {
        Self {
            schedule: Default::default(),
            wake: Notify::new(),
            answers: broadcast::channel(256).0,
            own: Default::default(),
            own_wake: Notify::new(),
            own_shown: tokio::sync::watch::channel(OwnPresence {
                presence: PresenceState::Offline,
                disabled: false,
            })
            .0,
        }
    }
}

/// Withdraws a subscription's demand when it ends.
struct DemandGuard<'a> {
    presence: &'a Presence,
    id: u64,
}

impl DemandGuard<'_> {
    fn set_roster(&self, roster: Vec<OwnedUserId>) {
        let mut schedule = self.presence.schedule.lock().unwrap();
        if let Some((_, demand)) = schedule.demands.iter_mut().find(|(id, _)| *id == self.id) {
            demand.roster = roster;
        }
        drop(schedule);
        self.presence.wake.notify_one();
    }
}

impl Drop for DemandGuard<'_> {
    fn drop(&mut self) {
        let mut schedule = self.presence.schedule.lock().unwrap();
        schedule.demands.retain(|(id, _)| *id != self.id);
        drop(schedule);
        self.presence.wake.notify_one();
    }
}

/// Withdraws a window's part in the account's own presence when it ends.
struct WindowGuard<'a> {
    presence: &'a Presence,
    id: u64,
}

impl Drop for WindowGuard<'_> {
    fn drop(&mut self) {
        self.presence.own.lock().unwrap().windows.remove(&self.id);
        self.presence.own_wake.notify_one();
    }
}

impl Presence {
    fn demand(&self, shown: Vec<OwnedUserId>, roster: Vec<OwnedUserId>) -> DemandGuard<'_> {
        let mut schedule = self.schedule.lock().unwrap();
        let id = schedule.next_demand;
        schedule.next_demand += 1;
        schedule.uses += 1;
        let uses = schedule.uses;
        for user in &shown {
            schedule.entries.entry(user.clone()).or_default().used = uses;
        }
        schedule.demands.push((id, Demand { shown, roster }));
        drop(schedule);
        self.wake.notify_one();
        DemandGuard { presence: self, id }
    }

    /// What is known about these users, for a snapshot.
    fn known<'u>(&self, users: impl IntoIterator<Item = &'u OwnedUserId>) -> Vec<UserPresence> {
        let schedule = self.schedule.lock().unwrap();
        let mut seen = HashSet::new();
        users
            .into_iter()
            .filter(|u| seen.insert(*u))
            .filter_map(|u| shown(u, schedule.entries.get(u)?))
            .collect()
    }

    fn disabled(&self) {
        self.schedule.lock().unwrap().disabled = true;
        self.own_shown.send_modify(|own| own.disabled = true);
        self.wake.notify_one();
        self.own_wake.notify_one();
    }
}

/// Runs the checks for as long as the account is active.
pub(crate) async fn check_task(active: Arc<Active>) {
    let presence = &active.presence;
    loop {
        let now = Instant::now();
        let own = {
            let own = presence.own.lock().unwrap();
            OwnView {
                probe: own.probe == Probe::NotDone,
                hold: own.probe == Probe::InFlight
                    || (own.probe == Probe::NotDone
                        && own.told.is_none()
                        && !own.windows.is_empty()),
            }
        };
        let next = presence.schedule.lock().unwrap().next(now, own);
        match next {
            Next::Probe => {
                presence.own.lock().unwrap().probe = Probe::InFlight;
                presence.schedule.lock().unwrap().fill.record(now);
                let probing = active.clone();
                spawn(async move {
                    probe(&probing).await;
                    probing.presence.wake.notify_one();
                });
            }
            Next::Check(user, kind) => {
                presence.schedule.lock().unwrap().sent(&user, kind, now);
                let client = active.client.clone();
                let checking = active.clone();
                spawn(async move {
                    let outcome = match fetch(&client, &user).await {
                        Ok(response) => Outcome::Known(known_of(response)),
                        Err(error) => outcome_of_error(error),
                    };
                    tracing::debug!(%user, ?kind, ?outcome, "presence checked");
                    let presence = &checking.presence;
                    let changed = {
                        let mut schedule = presence.schedule.lock().unwrap();
                        let changed = schedule.answered(&user, outcome, Instant::now());
                        schedule.trim();
                        changed
                    };
                    if let Some(changed) = changed {
                        let _ = presence.answers.send(changed);
                    }
                    presence.wake.notify_one();
                });
            }
            Next::Until(at) => {
                let wait = at
                    .saturating_duration_since(now)
                    .max(Duration::from_millis(10));
                let woken = presence.wake.notified();
                futures_util::pin_mut!(woken);
                let slept = sleep(wait);
                futures_util::pin_mut!(slept);
                futures_util::future::select(woken, slept).await;
            }
            Next::Idle => presence.wake.notified().await,
        }
    }
}

/// The members a room's list asks about, in the order they are asked
/// about: those who sent the room's latest events, the latest first, then
/// the rest by power, then by name.
async fn roster(room: &Room) -> Vec<OwnedUserId> {
    let members = match room.members_no_sync(RoomMemberships::JOIN).await {
        Ok(members) => members,
        Err(error) => {
            tracing::warn!(room = %room.room_id(), %error, "could not read the members for presence");
            return Vec::new();
        }
    };
    let mut recent: Vec<OwnedUserId> = Vec::new();
    if let Some((cache, _handles)) = crate::util::room_event_cache(room).await
        && let Ok(events) = cache.events().await
    {
        let mut seen = HashSet::new();
        for event in events.iter().rev().take(RECENT_EVENTS) {
            if let Some(sender) = event.sender()
                && seen.insert(sender.clone())
            {
                recent.push(sender);
            }
        }
    }
    let joined: HashSet<&UserId> = members.iter().map(|m| m.user_id()).collect();
    recent.retain(|u| joined.contains(&**u));
    let first: HashSet<OwnedUserId> = recent.iter().cloned().collect();
    let mut rest: Vec<_> = members
        .iter()
        .filter(|m| !first.contains(m.user_id()))
        .map(|m| {
            (
                std::cmp::Reverse(m.power_level()),
                m.name().to_lowercase(),
                m.user_id().to_owned(),
            )
        })
        .collect();
    rest.sort();
    recent.extend(rest.into_iter().map(|(_, _, u)| u));
    recent
}

impl Active {
    pub(super) async fn presence_stream(
        &self,
        params: PresenceParams,
        emitter: &Emitter,
    ) -> crate::error::Result<()> {
        let shown = params
            .users
            .iter()
            .map(|u| {
                OwnedUserId::try_from(u.as_str())
                    .map_err(|e| BackendError::bad_request(format!("user ID {u}: {e}")))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let room = params
            .room_id
            .as_deref()
            .map(|id| self.room(id))
            .transpose()?;
        let presence = &self.presence;
        let mut answers = presence.answers.subscribe();
        let mut updates = room.as_ref().map(|room| room.subscribe_to_updates());

        let members = match &room {
            Some(room) => {
                if !room.are_members_synced()
                    && let Err(error) = room.sync_members().await
                {
                    tracing::warn!(room = %room.room_id(), %error, "could not fetch the member list");
                }
                roster(room).await
            }
            None => Vec::new(),
        };
        let mut wanted: HashSet<OwnedUserId> = shown.iter().chain(&members).cloned().collect();
        let demand = presence.demand(shown.clone(), members);
        emitter.snap(&presence.known(&wanted));

        // Set when the room's memberships changed: the list is read again,
        // at most every `ROSTER_EVERY`.
        let mut roster_behind = false;
        let mut roster_read = Instant::now();
        enum Woke {
            Answer(Result<UserPresence, broadcast::error::RecvError>),
            /// Whether the room's memberships may have changed; `None` once
            /// its updates are over.
            Update(Option<bool>),
            Reread,
        }
        loop {
            let woke = {
                let update = async {
                    match updates.as_mut() {
                        Some(updates) => Some(updates.recv().await),
                        None => std::future::pending().await,
                    }
                };
                let (behind, read) = (roster_behind, roster_read);
                let reread = async move {
                    if behind {
                        sleep((read + ROSTER_EVERY).saturating_duration_since(Instant::now()))
                            .await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                };
                let answer = answers.recv();
                futures_util::pin_mut!(answer, update, reread);
                match futures_util::future::select(
                    futures_util::future::select(answer, update),
                    reread,
                )
                .await
                {
                    Either::Left((Either::Left((answer, _)), _)) => Woke::Answer(answer),
                    Either::Left((Either::Right((update, _)), _)) => Woke::Update(match update {
                        Some(Ok(RoomUpdate::Joined { updates, .. })) => {
                            Some(memberships_changed(&updates))
                        }
                        Some(Ok(_)) => Some(false),
                        Some(Err(broadcast::error::RecvError::Lagged(_))) => Some(true),
                        Some(Err(broadcast::error::RecvError::Closed)) | None => None,
                    }),
                    Either::Right(_) => Woke::Reread,
                }
            };
            match woke {
                Woke::Answer(answer) => {
                    let mut upserts = Vec::new();
                    let mut next = Some(answer);
                    let mut lagged = false;
                    while let Some(answer) = next {
                        match answer {
                            Ok(answer) if wanted.contains(answer.user_id.as_str()) => {
                                upserts.retain(|op: &KeyedOp<UserPresence>| {
                                    !matches!(op, KeyedOp::Upsert { value } if value.user_id == answer.user_id)
                                });
                                upserts.push(KeyedOp::Upsert { value: answer });
                            }
                            Ok(_) => {}
                            Err(broadcast::error::RecvError::Lagged(_)) => lagged = true,
                            Err(broadcast::error::RecvError::Closed) => return Ok(()),
                        }
                        next = answers.recv().now_or_never();
                    }
                    if lagged {
                        // Some answers were missed: everything again.
                        emitter.snap(&presence.known(&wanted));
                    } else {
                        emitter.diff(&upserts);
                    }
                }
                Woke::Update(Some(changed)) => roster_behind |= changed,
                Woke::Update(None) => updates = None,
                Woke::Reread => {
                    let Some(room) = &room else { continue };
                    roster_behind = false;
                    roster_read = Instant::now();
                    let members = roster(room).await;
                    wanted = shown.iter().chain(&members).cloned().collect();
                    demand.set_roster(members);
                    emitter.snap(&presence.known(&wanted));
                }
            }
        }
    }

    pub(super) async fn own_presence_stream(
        &self,
        activity: Activity,
        emitter: &Emitter,
    ) -> crate::error::Result<()> {
        let presence = &self.presence;
        let _window = {
            let mut own = presence.own.lock().unwrap();
            let id = own.next_window;
            own.next_window += 1;
            own.windows.insert(id, activity);
            WindowGuard { presence, id }
        };
        presence.own_wake.notify_one();
        let mut shown = presence.own_shown.subscribe();
        loop {
            emitter.snap(&*shown.borrow_and_update());
            if shown.changed().await.is_err() {
                return Ok(());
            }
        }
    }
}

/// Tells the homeserver the account's own presence for as long as the
/// account is active.
pub(crate) async fn own_task(active: Arc<Active>) {
    let presence = &active.presence;
    loop {
        // A window replaced by another (a reload, a change of activity)
        // leaves no gap to tell.
        sleep(OWN_SETTLE).await;
        let now = Instant::now();
        let (wanted, told, paused, disabled) = {
            let own = presence.own.lock().unwrap();
            (
                own.wanted(),
                own.told,
                own.paused_until.filter(|until| *until > now),
                presence.schedule.lock().unwrap().disabled,
            )
        };
        let due = match told {
            _ if disabled => None,
            // Nothing was told yet, and nothing visible wants anything.
            None if wanted == PresenceState::Offline => None,
            Some((state, _)) if state != wanted => Some(now),
            None => Some(now),
            Some((PresenceState::Offline, _)) => None,
            Some((_, at)) => Some(at + HEARTBEAT),
        };
        let due = match (due, paused) {
            (Some(due), Some(paused)) => Some(due.max(paused)),
            (due, _) => due,
        };
        if let Some(due) = due
            && due <= now
        {
            tell(&active, wanted).await;
            continue;
        }
        let woken = presence.own_wake.notified();
        futures_util::pin_mut!(woken);
        match due {
            Some(due) => {
                let slept = sleep(due.saturating_duration_since(now));
                futures_util::pin_mut!(slept);
                futures_util::future::select(woken, slept).await;
            }
            None => woken.await,
        }
    }
}

fn sdk_state(state: PresenceState) -> SdkPresence {
    match state {
        PresenceState::Online => SdkPresence::Online,
        PresenceState::Unavailable => SdkPresence::Unavailable,
        PresenceState::Offline | PresenceState::Unknown => SdkPresence::Offline,
    }
}

/// Tells the homeserver `state`, reading the status message first so that
/// it stays, and afterwards reads the state back once to find a homeserver
/// that keeps no presence.
async fn tell(active: &Active, state: PresenceState) {
    let presence = &active.presence;
    let client = &active.client;
    // The sliding sync carries the same state from now on.
    let _ = client.set_presence(sdk_state(state), None, false).await;

    let status_read = presence.own.lock().unwrap().status_read;
    if !status_read {
        turn(presence).await;
        match fetch(client, &active.user_id).await {
            Ok(response) => {
                // Synapse answers a bare `offline` both when it keeps no
                // presence and for an account that never had any: telling
                // and reading back decides.
                let mut own = presence.own.lock().unwrap();
                #[allow(deprecated)]
                {
                    own.status_msg = response.status_msg.filter(|s| !s.is_empty());
                }
                own.status_read = true;
            }
            Err(error) => {
                let disabled = error.matrix.as_ref().is_some_and(|m| m.status == 403);
                if disabled {
                    presence.disabled();
                    return;
                }
                let not_found = error.matrix.as_ref().is_some_and(|m| m.status == 404);
                if not_found {
                    presence.own.lock().unwrap().status_read = true;
                } else {
                    own_failed(presence, error);
                    return;
                }
            }
        }
    }

    let status_msg = presence.own.lock().unwrap().status_msg.clone();
    let mut request = set_presence::v3::Request::new(active.user_id.clone(), sdk_state(state));
    #[allow(deprecated)]
    {
        request.status_msg = status_msg;
    }
    let result = client
        .send(request)
        .with_request_config(at_once())
        .await
        .map_err(IntoBackendError::into_backend_error);
    match result {
        Ok(_) => {
            let probe = {
                let mut own = presence.own.lock().unwrap();
                own.told = Some((state, Instant::now()));
                own.failures = 0;
                let probe = state != PresenceState::Offline && own.probe == Probe::NotDone;
                if probe {
                    own.probe = Probe::InFlight;
                }
                probe
            };
            presence.own_shown.send_modify(|own| own.presence = state);
            let known = Known {
                presence: state,
                status_msg: presence.own.lock().unwrap().status_msg.clone(),
                currently_active: state == PresenceState::Online,
                last_active_ts: Some(now_ms()),
                checked_ts: now_ms(),
            };
            let changed =
                presence
                    .schedule
                    .lock()
                    .unwrap()
                    .told(&active.user_id, known, Instant::now());
            if let Some(changed) = changed {
                let _ = presence.answers.send(changed);
            }
            tracing::debug!(?state, "own presence told");
            if probe {
                turn(presence).await;
                self::probe(active).await;
            }
        }
        Err(error) => {
            if error.matrix.as_ref().is_some_and(|m| m.status == 403) {
                presence.disabled();
            } else {
                own_failed(presence, error);
            }
        }
    }
}

/// Waits until a check may be sent, and counts it: the account's own reads
/// keep to the pace of the others.
async fn turn(presence: &Presence) {
    loop {
        let now = Instant::now();
        let free = {
            let mut schedule = presence.schedule.lock().unwrap();
            let free = schedule.fill.free_at(FILL, now);
            if free <= now {
                schedule.fill.record(now);
            }
            free
        };
        if free <= now {
            return;
        }
        sleep(free.saturating_duration_since(now)).await;
    }
}

/// Reads the account's own presence back. A homeserver that keeps none
/// answers Synapse's bare `offline` after the account told it otherwise, or
/// refuses (Tuwunel, Continuwuity): nothing is asked of it again. Anything
/// else is the account's presence, as for any user.
async fn probe(active: &Active) {
    let presence = &active.presence;
    let result = fetch(&active.client, &active.user_id).await;
    let told_active = matches!(
        presence.own.lock().unwrap().told,
        Some((PresenceState::Online | PresenceState::Unavailable, _))
    );
    let outcome = match result {
        Ok(response)
            if told_active
                && response.presence == SdkPresence::Offline
                && response.last_active_ago.is_none() =>
        {
            Outcome::Disabled
        }
        Ok(response) => Outcome::Known(known_of(response)),
        Err(error) if error.matrix.as_ref().is_some_and(|m| m.status == 403) => Outcome::Disabled,
        Err(error) => outcome_of_error(error),
    };
    tracing::debug!(?outcome, "own presence read back");
    let done = !matches!(outcome, Outcome::Failed | Outcome::Limited(_));
    if matches!(outcome, Outcome::Disabled) {
        tracing::info!("the homeserver keeps no presence; not asking again");
        presence.disabled();
    } else {
        let changed = {
            let mut schedule = presence.schedule.lock().unwrap();
            schedule.in_flight.insert(active.user_id.clone());
            schedule.answered(&active.user_id, outcome, Instant::now())
        };
        if let Some(changed) = changed {
            let _ = presence.answers.send(changed);
        }
    }
    // A failure leaves it to be done again; a limit pauses the checks.
    presence.own.lock().unwrap().probe = if done { Probe::Done } else { Probe::NotDone };
}

fn own_failed(presence: &Presence, error: BackendError) {
    let mut own = presence.own.lock().unwrap();
    let pause = match &error.matrix {
        Some(m) if m.status == 429 => m
            .retry_after_ms
            .map_or(LIMITED, |ms| Duration::from_millis(ms.max(1000).into()))
            .min(MOST_LIMITED),
        _ => {
            own.failures = own.failures.saturating_add(1);
            backoff(own.failures, FIRST_BACKOFF)
        }
    };
    tracing::debug!(%error, ?pause, "could not tell the own presence");
    own.paused_until = Some(Instant::now() + pause);
}

/// Tells the homeserver the account is offline, if it was told anything
/// else: when the account stops.
pub(crate) async fn tell_offline(active: &Active) {
    let told = active.presence.own.lock().unwrap().told;
    if !matches!(told, Some((state, _)) if state != PresenceState::Offline) {
        return;
    }
    let status_msg = active.presence.own.lock().unwrap().status_msg.clone();
    let mut request = set_presence::v3::Request::new(active.user_id.clone(), SdkPresence::Offline);
    #[allow(deprecated)]
    {
        request.status_msg = status_msg;
    }
    let config = RequestConfig::default()
        .disable_retry()
        .timeout(Duration::from_secs(3));
    if let Err(error) = active
        .client
        .send(request)
        .with_request_config(config)
        .await
    {
        tracing::debug!(%error, "could not tell the homeserver the account is offline");
    }
}

/// Whether a sync changed who is in the room.
fn memberships_changed(updates: &matrix_sdk::sync::JoinedRoomUpdate) -> bool {
    #[derive(serde::Deserialize)]
    struct Typed<'a> {
        #[serde(rename = "type", borrow)]
        event_type: std::borrow::Cow<'a, str>,
    }
    let is_member = |json: &str| {
        serde_json::from_str::<Typed<'_>>(json).is_ok_and(|t| t.event_type == "m.room.member")
    };
    let state = match &updates.state {
        matrix_sdk::sync::State::Before(events) | matrix_sdk::sync::State::After(events) => events,
    };
    state.iter().any(|e| is_member(e.json().get()))
        || updates
            .timeline
            .events
            .iter()
            .any(|e| is_member(e.raw().json().get()))
}

#[cfg(test)]
mod tests {
    use dirac_protocol::ErrorCode;

    use super::*;

    fn user(n: usize) -> OwnedUserId {
        OwnedUserId::try_from(format!("@u{n}:example.org")).unwrap()
    }

    fn state(presence: PresenceState) -> Outcome {
        Outcome::Known(Known {
            presence,
            status_msg: None,
            currently_active: false,
            last_active_ts: None,
            checked_ts: 0,
        })
    }

    fn demand(schedule: &mut Schedule, shown: Vec<OwnedUserId>, roster: Vec<OwnedUserId>) -> u64 {
        let id = schedule.next_demand;
        schedule.next_demand += 1;
        schedule.demands.push((id, Demand { shown, roster }));
        id
    }

    /// Runs the schedule for `span`, answering every check at once, and
    /// returns the checks with when they went out.
    fn run(
        schedule: &mut Schedule,
        from: Instant,
        span: Duration,
        answer: impl Fn(&UserId) -> Outcome,
    ) -> Vec<(Duration, OwnedUserId, Kind)> {
        let mut sent = Vec::new();
        let mut now = from;
        while now < from + span {
            match schedule.next(now, OwnView::default()) {
                Next::Check(user, kind) => {
                    schedule.sent(&user, kind, now);
                    schedule.answered(&user, answer(&user), now);
                    sent.push((now - from, user, kind));
                }
                Next::Until(at) => now = at.max(now + Duration::from_millis(1)),
                Next::Idle => break,
                Next::Probe => unreachable!("no probe without the account's own view"),
            }
        }
        sent
    }

    fn most_in_any(sent: &[(Duration, OwnedUserId, Kind)], kind: Kind, span: Duration) -> usize {
        let times: Vec<Duration> = sent.iter().filter(|s| s.2 == kind).map(|s| s.0).collect();
        times
            .iter()
            .map(|start| {
                times
                    .iter()
                    .filter(|t| **t >= *start && **t < *start + span)
                    .count()
            })
            .max()
            .unwrap_or(0)
    }

    #[test]
    fn nothing_is_asked_without_a_list() {
        let mut schedule = Schedule::default();
        assert_eq!(
            schedule.next(Instant::now(), OwnView::default()),
            Next::Idle
        );
    }

    #[test]
    fn a_list_fills_at_the_pace_shown_users_first() {
        let mut schedule = Schedule::default();
        let roster: Vec<_> = (0..300).map(user).collect();
        let shown: Vec<_> = (290..300).map(user).collect();
        demand(&mut schedule, shown.clone(), roster);
        let sent = run(
            &mut schedule,
            Instant::now(),
            Duration::from_secs(120),
            |_| state(PresenceState::Offline),
        );
        let fills: Vec<_> = sent.iter().filter(|s| s.2 == Kind::Fill).collect();
        assert_eq!(fills.len(), 300, "every member is asked about once");
        let first: Vec<_> = fills[..10].iter().map(|s| s.1.clone()).collect();
        assert_eq!(first, shown, "the users shown come first");
        assert!(most_in_any(&sent, Kind::Fill, Duration::from_secs(1)) <= FILL.max);
        // 300 at most five a second, 220 ms apart, take a little over a
        // minute.
        assert!(fills.last().unwrap().0 >= Duration::from_secs(65));
        assert!(fills.last().unwrap().0 <= Duration::from_secs(67));
        let gaps = fills.windows(2).map(|w| w[1].0 - w[0].0);
        assert!(gaps.min().unwrap() >= FILL.gap);
    }

    #[test]
    fn only_users_shown_are_rechecked_at_the_pace_active_first() {
        let mut schedule = Schedule::default();
        let roster: Vec<_> = (0..40).map(user).collect();
        let shown: Vec<_> = (0..20).map(user).collect();
        demand(&mut schedule, shown, roster);
        // Even users are online.
        let answer = |u: &UserId| {
            let n: usize = u.localpart()[1..].parse().unwrap();
            state(if n.is_multiple_of(2) {
                PresenceState::Online
            } else {
                PresenceState::Offline
            })
        };
        let start = Instant::now();
        let sent = run(&mut schedule, start, Duration::from_secs(600), answer);
        let rechecks: Vec<_> = sent.iter().filter(|s| s.2 == Kind::Recheck).collect();
        assert!(rechecks.iter().all(|s| {
            let n: usize = s.1.localpart()[1..].parse().unwrap();
            n < 20
        }));
        assert!(most_in_any(&sent, Kind::Recheck, Duration::from_secs(60)) <= RECHECK.max);
        // Rechecks and fills together keep to the pace of a second.
        let all: Vec<_> = sent
            .iter()
            .map(|(at, user, _)| (*at, user.clone(), Kind::Fill))
            .collect();
        assert!(most_in_any(&all, Kind::Fill, Duration::from_secs(1)) <= FILL.max);
        // Ten minutes: no more than the pace allows, and some.
        assert!(
            rechecks.len() <= 60 && rechecks.len() >= 50,
            "{}",
            rechecks.len()
        );
        // Users seen online are rechecked before those seen offline.
        let first_round: Vec<usize> = rechecks[..6]
            .iter()
            .map(|s| s.1.localpart()[1..].parse().unwrap())
            .collect();
        assert!(
            first_round.iter().all(|n| n.is_multiple_of(2)),
            "{first_round:?}"
        );
    }

    #[test]
    fn a_limit_pauses_everything_for_as_long_as_it_says() {
        let mut schedule = Schedule::default();
        demand(&mut schedule, vec![], (0..50).map(user).collect());
        let start = Instant::now();
        let limited = std::cell::Cell::new(false);
        let sent = run(&mut schedule, start, Duration::from_secs(40), |_| {
            if limited.replace(true) {
                state(PresenceState::Offline)
            } else {
                Outcome::Limited(Duration::from_secs(30))
            }
        });
        assert_eq!(sent[0].0, Duration::ZERO);
        assert!(sent[1].0 >= Duration::from_secs(30), "{:?}", sent[1].0);
    }

    #[test]
    fn failures_back_off_and_keep_what_was_known() {
        let mut schedule = Schedule::default();
        let start = Instant::now();
        let alice = user(1);
        demand(&mut schedule, vec![alice.clone()], vec![]);
        assert_eq!(
            schedule.next(start, OwnView::default()),
            Next::Check(alice.clone(), Kind::Fill)
        );
        schedule.sent(&alice, Kind::Fill, start);
        schedule.answered(&alice, state(PresenceState::Online), start);
        let later = start + DUE_ACTIVE;
        assert_eq!(
            schedule.next(later, OwnView::default()),
            Next::Check(alice.clone(), Kind::Recheck)
        );
        schedule.sent(&alice, Kind::Recheck, later);
        let shown = schedule.answered(&alice, Outcome::Failed, later).unwrap();
        assert_eq!(shown.presence, PresenceState::Online);
        assert!(shown.stale);
        match schedule.next(later, OwnView::default()) {
            Next::Until(at) => assert!(at >= later + FIRST_BACKOFF.mul_f64(0.79)),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn what_the_account_tells_shows_at_once() {
        let mut schedule = Schedule::default();
        let me = user(0);
        demand(&mut schedule, vec![me.clone()], vec![]);
        let start = Instant::now();
        assert_eq!(
            schedule.next(start, OwnView::default()),
            Next::Check(me.clone(), Kind::Fill)
        );
        schedule.sent(&me, Kind::Fill, start);
        let Outcome::Known(offline) = state(PresenceState::Offline) else {
            unreachable!()
        };
        let mut online = offline.clone();
        online.presence = PresenceState::Online;
        let shown = schedule.told(&me, online, start).expect("a change");
        assert_eq!(shown.presence, PresenceState::Online);
        assert!(
            schedule.in_flight.contains(&me),
            "the check under way stays"
        );
        // The check's answer comes later and counts as usual.
        assert!(
            schedule
                .answered(&me, Outcome::Known(offline), start)
                .is_some()
        );
        assert!(!schedule.in_flight.contains(&me));
    }

    #[test]
    fn a_homeserver_without_presence_is_asked_nothing_more() {
        let mut schedule = Schedule::default();
        demand(&mut schedule, vec![], (0..50).map(user).collect());
        let sent = run(
            &mut schedule,
            Instant::now(),
            Duration::from_secs(60),
            |_| Outcome::Disabled,
        );
        assert_eq!(sent.len(), 1);
    }

    #[test]
    fn a_list_closed_stops_the_checks() {
        let mut schedule = Schedule::default();
        let id = demand(&mut schedule, vec![], (0..50).map(user).collect());
        let start = Instant::now();
        let sent = run(&mut schedule, start, Duration::from_secs(2), |_| {
            state(PresenceState::Offline)
        });
        assert!(!sent.is_empty());
        schedule.demands.retain(|(d, _)| *d != id);
        assert_eq!(
            schedule.next(start + Duration::from_secs(3), OwnView::default()),
            Next::Idle
        );
    }

    #[test]
    fn checks_wait_for_the_own_state_then_read_it_back_first() {
        let mut schedule = Schedule::default();
        demand(&mut schedule, vec![user(1)], vec![]);
        let start = Instant::now();
        let hold = OwnView {
            probe: true,
            hold: true,
        };
        match schedule.next(start, hold) {
            Next::Until(at) => assert!(at <= start + Duration::from_millis(250)),
            other => panic!("{other:?}"),
        }
        // Not past the hold.
        assert!(matches!(
            schedule.next(start + OWN_HOLD + Duration::from_millis(1), hold),
            Next::Probe
        ));
        let told = OwnView {
            probe: true,
            hold: false,
        };
        assert_eq!(schedule.next(start, told), Next::Probe);
        let done = OwnView::default();
        assert_eq!(schedule.next(start, done), Next::Check(user(1), Kind::Fill));
    }

    #[test]
    fn errors_are_sorted_by_what_they_mean() {
        let error = |status: u16, errcode: &str, message: &str, retry: Option<u32>| BackendError {
            code: ErrorCode::Matrix,
            message: message.to_owned(),
            matrix: Some(dirac_protocol::MatrixErrorInfo {
                errcode: errcode.to_owned(),
                status,
                retry_after_ms: retry,
            }),
        };
        assert!(matches!(
            outcome_of_error(error(429, "M_LIMIT_EXCEEDED", "", Some(12_000))),
            Outcome::Limited(d) if d == Duration::from_secs(12)
        ));
        assert!(matches!(
            outcome_of_error(error(429, "M_LIMIT_EXCEEDED", "", None)),
            Outcome::Limited(d) if d == LIMITED
        ));
        assert!(matches!(
            outcome_of_error(error(404, "M_NOT_FOUND", "not found", None)),
            Outcome::Known(Known {
                presence: PresenceState::Unknown,
                ..
            })
        ));
        assert!(matches!(
            outcome_of_error(error(
                403,
                "M_FORBIDDEN",
                "Presence is disabled on this server",
                None
            )),
            Outcome::Disabled
        ));
        assert!(matches!(
            outcome_of_error(error(502, "M_UNKNOWN", "", None)),
            Outcome::Failed
        ));
        assert!(matches!(
            outcome_of_error(BackendError::new(ErrorCode::Network, "down")),
            Outcome::Failed
        ));
    }

    #[test]
    fn the_pace_window_counts_a_sliding_span() {
        let mut window = Window::default();
        let start = Instant::now();
        let pace = Pace {
            max: 2,
            per: Duration::from_secs(10),
            gap: Duration::ZERO,
        };
        window.record(start);
        window.record(start + Duration::from_secs(4));
        assert_eq!(
            window.free_at(pace, start + Duration::from_secs(5)),
            start + Duration::from_secs(10)
        );
        assert_eq!(
            window.free_at(pace, start + Duration::from_secs(11)),
            start + Duration::from_secs(11)
        );
    }
}
