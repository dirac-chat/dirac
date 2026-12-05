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
//! - **Rechecking**: users already known are asked about again at most
//!   [`RECHECK`] times a minute, the most overdue first. A user is due again
//!   sooner while shown and sooner while last seen online or idle, so that a
//!   list sees them leave; members of an open list who are not shown are due
//!   too, only less often.
//! - **Activity first**: a member who sends a message, a receipt or a typing
//!   notice in an open list's room, and a user whose profile opens, goes
//!   ahead of the other rechecks once their answer is older than
//!   [`NUDGE_AFTER`], within the same pace of a minute.
//!
//! Checks of every kind together never exceed [`FILL`] a second.
//!
//! A homeserver that limits the checks (429) pauses the schedule for as long
//! as it says; failures back off. A request that fails never turns a known
//! state into a guess: the last answer stays, marked `stale`.
//!
//! The account's own presence is online for as long as the account syncs
//! and a window shows it (`ownPresence` subscriptions, hidden or minimized
//! windows included), as Dirac 1.9 was, whose classic `/sync` the homeserver
//! counted as the user being online whether its page was in view or not.
//! Dirac neither tells "unavailable" from an idle timer nor "offline" on its
//! way out: once the sync stops (no window left, the app quit, or Android
//! pausing it in the background), nothing more is told, and the
//! homeserver's own timeout takes the account offline, as it did for 1.9.
//!
//! Simplified sliding sync carries the presence parameter too, but only
//! Tuwunel applies it; the account's sync says online while a window shows
//! the account (offline for an account signed in beside the one in view).
//! On Tuwunel (it names itself at `/_tuwunel/server_version`) the state is
//! told once, because the sync's parameter takes effect only from its next
//! request and the first ones went out before a window showed the account;
//! the sync keeps it from then on. Elsewhere the state is told again every
//! [`HEARTBEAT`]: Synapse marks a device offline about half a minute after
//! it last heard from it outside a classic `/sync`.
//!
//! While the app is in the background ([`set_in_background`]: Android
//! pauses the activity, and its frozen page may never say it is hidden),
//! the checks of other users stop at once, nothing is told, and the sync's
//! parameter says offline, so the homeserver lets the account go as it did
//! when Dirac 1.9's page was frozen; back in front, both return.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};

use dirac_protocol::{
    BackendError, KeyedOp,
    presence::{OwnPresence, PresenceParams, PresenceState, UserPresence},
};
use futures_util::{FutureExt, future::Either};
use matrix_sdk::{
    Client, Room, RoomMemberships,
    executor::spawn,
    ruma::{
        MilliSecondsSinceUnixEpoch, OwnedUserId, UserId, api::client::presence::get_presence,
        presence::PresenceState as SdkPresence, time::Instant,
    },
    sleep::sleep,
    sync::RoomUpdate,
};
use tokio::sync::{Notify, broadcast};

use matrix_sdk_ui::sync_service::State as SyncState;

use super::Active;
use crate::conn::Emitter;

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
/// The same for a member of an open list who is not shown. A member the
/// homeserver keeps no presence for is not asked again.
const DUE_LISTED_ACTIVE: Duration = Duration::from_secs(2 * 60);
const DUE_LISTED_OFFLINE: Duration = Duration::from_secs(10 * 60);
/// Activity puts a member first in line once their answer is this old.
pub(crate) const NUDGE_AFTER: Duration = Duration::from_secs(30);
/// Checks that go unanswered this long, failing or waiting out a limit,
/// leave every answer `stale`: nothing shows as current that could not be
/// asked again.
const OUTAGE: Duration = Duration::from_secs(2 * 60);
/// How long an answer shows as current: older ones go `stale` until they
/// are answered again, so that a list opened again, or one too large to
/// keep up with, shows nothing old as current.
const CURRENT_FOR: Duration = Duration::from_secs(15 * 60);
/// A subscription with no more users shown than this is a profile, or the
/// like: its users go first in line.
const PROFILE_USERS: usize = 3;
/// How many users' answers are kept, those no list wants first to go.
const KEPT: usize = 10_000;
/// How long the schedule pauses after the first failure that is not the
/// user's, doubling up to [`MOST_BACKOFF`].
const FIRST_BACKOFF: Duration = Duration::from_secs(5);
const MOST_BACKOFF: Duration = Duration::from_secs(5 * 60);
/// A 404 about a user who had presence is asked again this soon, doubling,
/// at most [`NOT_FOUND_RETRIES`] times before it counts as nothing known:
/// Tuwunel answers 404 to a check that crosses the user's own change.
const NOT_FOUND_RETRY: Duration = Duration::from_secs(2);
const NOT_FOUND_RETRIES: u32 = 3;
/// How long a 429 without a time pauses the schedule.
const LIMITED: Duration = Duration::from_secs(30);
/// How many of a room's latest events name the senders asked about first.
const RECENT_EVENTS: usize = 100;
/// How often an open list reads its room's members again, at most.
const ROSTER_EVERY: Duration = Duration::from_secs(10);

/// The account's own presence is told again this often while it is
/// online (Synapse forgets a device it has not heard from in 30 s).
pub(crate) const HEARTBEAT: Duration = Duration::from_secs(25);
/// How long a change of windows or of the sync waits before it is looked
/// at, so that a window replacing another (a reload) changes nothing.
const OWN_SETTLE: Duration = Duration::from_millis(500);

/// Whether the app is in the background, for every account.
static IN_BACKGROUND: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Tells presence the app went to the background or came back. The host
/// wakes every account's tasks afterwards ([`Presence::woken`]).
pub fn set_in_background(background: bool) {
    IN_BACKGROUND.store(background, std::sync::atomic::Ordering::SeqCst);
}

fn in_background() -> bool {
    IN_BACKGROUND.load(std::sync::atomic::Ordering::SeqCst)
}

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
    /// When the user was last asked about, answered or not: any later look
    /// is a repeat, held to [`RECHECK`].
    attempted: Option<Instant>,
    /// The last attempt failed for this user alone, so many times in a row;
    /// it is not tried again before `retry`.
    failures: u32,
    retry: Option<Instant>,
    /// The last attempt failed, whatever the reason.
    stale: bool,
    /// When a list last wanted the user, to drop the least wanted first.
    used: u64,
    /// Asked about ahead of everyone else: the user was active in an open
    /// list's room, or their profile opened.
    nudged: bool,
}

impl Entry {
    /// How long after an answer the user is due again, if ever: `shown`
    /// when a UI shows them (a profile, a row in view), not when they are
    /// only in an open list.
    fn interval(&self, shown: bool) -> Option<Duration> {
        let state = self.known.as_ref().map(|k| k.presence);
        Some(match (state, shown) {
            (Some(PresenceState::Online | PresenceState::Unavailable), true) => DUE_ACTIVE,
            (Some(PresenceState::Offline), true) => DUE_OFFLINE,
            (_, true) => DUE_UNKNOWN,
            (Some(PresenceState::Online | PresenceState::Unavailable), false) => DUE_LISTED_ACTIVE,
            (Some(PresenceState::Offline), false) => DUE_LISTED_OFFLINE,
            (_, false) => return None,
        })
    }

    /// Puts the user first in line, unless they were answered for lately.
    fn nudge(&mut self, now: Instant) {
        if self
            .answered
            .is_none_or(|answered| now.saturating_duration_since(answered) >= NUDGE_AFTER)
        {
            self.nudged = true;
        }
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
    /// No presence request is sent before this, the account's own
    /// included: the homeserver limited us, or failed.
    paused_until: Option<Instant>,
    failures: u32,
    /// Since when checks have failed or waited out a limit, with no answer
    /// in between.
    unanswered_since: Option<Instant>,
    /// Every answer was made stale for an [`OUTAGE`] that is not over yet.
    outage: bool,
    /// What the streams are to show of answers changed outside a check:
    /// made stale, or cleared.
    pending: Vec<UserPresence>,
    /// The homeserver keeps no presence: nothing is asked again.
    disabled: bool,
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
        if self.disabled || own.background || self.demands.is_empty() {
            return Next::Idle;
        }
        let aged_at = self.age(now);
        if own.hold {
            return Next::Until(now + Duration::from_millis(250));
        }
        let outage_at = self
            .unanswered_since
            .filter(|_| !self.outage)
            .map(|since| since + OUTAGE);
        if outage_at.is_some_and(|at| at <= now) {
            self.expire();
        }
        if let Some(until) = self.paused_until {
            if until > now {
                let wake = [outage_at.filter(|at| *at > now), aged_at]
                    .into_iter()
                    .flatten()
                    .fold(until, Instant::min);
                return Next::Until(wake);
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

        // Users never answered for are filled in, the nudged first. Users
        // answered for are rechecked, the nudged first, then the most
        // overdue for how often they are due: when there are more due than
        // the pace allows, everyone waits the same multiple of their
        // interval, and nobody waits for good.
        let mut fill: Option<(bool, &OwnedUserId)> = None;
        let mut recheck: Option<((bool, std::cmp::Reverse<u128>), &OwnedUserId)> = None;
        let mut later: Option<Instant> = None;
        let mut seen = HashSet::new();
        for (user, shown) in self.wanted() {
            if !seen.insert(user) || self.in_flight.contains(user) {
                continue;
            }
            let entry = self.entries.get(user);
            if let Some(retry) = entry.and_then(|e| e.retry).filter(|at| *at > now) {
                later = Some(later.map_or(retry, |l| l.min(retry)));
                continue;
            }
            let nudged = entry.is_some_and(|e| e.nudged);
            match entry.filter(|e| e.attempted.is_some()) {
                None => {
                    if fill.is_none_or(|(first, _)| nudged && !first) {
                        fill = Some((nudged, user));
                    }
                }
                // Asked about before and never answered (the look failed):
                // a repeat, due once its retry allows.
                Some(entry) if entry.answered.is_none() => {
                    let since = now
                        .saturating_duration_since(entry.attempted.expect("attempted"))
                        .as_millis();
                    let overdue = since * 1000 / DUE_ACTIVE.as_millis();
                    let rank = (!nudged, std::cmp::Reverse(overdue));
                    if recheck.is_none_or(|(best, _)| rank < best) {
                        recheck = Some((rank, user));
                    }
                }
                Some(entry) => {
                    let answered = entry.answered.expect("answered");
                    let Some(interval) = entry.interval(shown) else {
                        if !nudged {
                            continue;
                        }
                        // Not due by itself, but active lately.
                        let rank = (false, std::cmp::Reverse(u128::MAX));
                        if recheck.is_none_or(|(best, _)| rank < best) {
                            recheck = Some((rank, user));
                        }
                        continue;
                    };
                    let due = answered + interval;
                    if !nudged && due > now {
                        later = Some(later.map_or(due, |l| l.min(due)));
                        continue;
                    }
                    let overdue = now.saturating_duration_since(answered).as_millis() * 1000
                        / interval.as_millis().max(1);
                    let rank = (!nudged, std::cmp::Reverse(overdue));
                    if recheck.is_none_or(|(best, _)| rank < best) {
                        recheck = Some((rank, user));
                    }
                }
            }
        }
        let fill = fill.map(|(_, user)| user.clone());
        let recheck = recheck.map(|(_, user)| user.clone());

        // A recheck goes first whenever the pace of a minute allows one, so
        // that both make progress: behind a long first sweep, a member
        // active in the room is not left as they were.
        let mut wait = [later, aged_at].into_iter().flatten().min();
        if let Some(user) = recheck {
            let free = self
                .recheck
                .free_at(RECHECK, now)
                .max(self.fill.free_at(FILL, now));
            if free <= now {
                return Next::Check(user, Kind::Recheck);
            }
            wait = Some(wait.map_or(free, |w| w.min(free)));
        }
        if let Some(user) = fill {
            let free = self.fill.free_at(FILL, now);
            if free <= now {
                return Next::Check(user, Kind::Fill);
            }
            wait = Some(wait.map_or(free, |w| w.min(free)));
        }
        wait.map_or(Next::Idle, Next::Until)
    }

    fn sent(&mut self, user: &UserId, kind: Kind, now: Instant) {
        self.entries.entry(user.to_owned()).or_default().attempted = Some(now);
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
        if self.disabled {
            // Asked before the homeserver was found to keep no presence:
            // nothing it answers now is kept or shown.
            return None;
        }
        if matches!(outcome, Outcome::Disabled) {
            self.disable();
            return None;
        }
        let entry = self.entries.entry(user.to_owned()).or_default();
        let before = entry.known.clone().map(|k| (k, entry.stale));
        // A 404 means nothing is known, unless the user had presence: then
        // it is likely Tuwunel's for a check that crossed their own change,
        // and they are asked again soon, still shown as they were.
        let had_presence = before
            .as_ref()
            .is_some_and(|(k, _)| k.presence != PresenceState::Unknown);
        let outcome = match outcome {
            Outcome::NotFound if had_presence && entry.failures < NOT_FOUND_RETRIES => {
                Outcome::NotFound
            }
            Outcome::NotFound => Outcome::Known(nothing_known()),
            other => other,
        };
        match outcome {
            Outcome::Known(known) => {
                entry.known = Some(known);
                entry.answered = Some(now);
                entry.nudged = false;
                entry.failures = 0;
                entry.retry = None;
                entry.stale = false;
                self.failures = 0;
                self.unanswered_since = None;
                self.outage = false;
            }
            Outcome::NotFound => {
                entry.failures += 1;
                entry.retry = Some(now + backoff(entry.failures, NOT_FOUND_RETRY));
                self.failures = 0;
                self.unanswered_since = None;
                self.outage = false;
            }
            Outcome::UserFailed => {
                entry.failures = entry.failures.saturating_add(1);
                entry.retry = Some(now + backoff(entry.failures, Duration::from_secs(30)));
                entry.stale = entry.known.is_some();
            }
            Outcome::Limited(pause) => {
                entry.stale = entry.known.is_some();
                self.unanswered_since.get_or_insert(now);
                self.paused_until = Some(extend(self.paused_until, now + pause));
            }
            Outcome::Failed => {
                entry.stale = entry.known.is_some();
                self.unanswered_since.get_or_insert(now);
                self.failures = self.failures.saturating_add(1);
                let until = now + backoff(self.failures, FIRST_BACKOFF);
                self.paused_until = Some(extend(self.paused_until, until));
            }
            Outcome::Disabled => unreachable!("handled above"),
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

    /// Pauses every presence request of the account until `until`, its own
    /// included, for as long as the homeserver asked: a pause under way that
    /// ends later stays as it is.
    fn pause_until(&mut self, until: Instant) {
        self.paused_until = Some(extend(self.paused_until, until));
    }

    /// The homeserver limited a request of the account's own: every
    /// presence request pauses, as for a limited check, and the time
    /// without answers counts toward an [`OUTAGE`].
    fn limited(&mut self, until: Instant, now: Instant) {
        self.pause_until(until);
        self.unanswered_since.get_or_insert(now);
    }

    /// Marks the answers older than [`CURRENT_FOR`] stale, and returns when
    /// the next one will be.
    fn age(&mut self, now: Instant) -> Option<Instant> {
        let mut next: Option<Instant> = None;
        for (user, entry) in &mut self.entries {
            let (Some(answered), Some(_)) = (entry.answered, &entry.known) else {
                continue;
            };
            if entry.stale {
                continue;
            }
            let old_at = answered + CURRENT_FOR;
            if old_at <= now {
                entry.stale = true;
                self.pending.extend(shown(user, entry));
            } else {
                next = Some(next.map_or(old_at, |n| n.min(old_at)));
            }
        }
        next
    }

    /// When the pause under way ends, if one is.
    fn paused(&self, now: Instant) -> Option<Instant> {
        self.paused_until.filter(|until| *until > now)
    }

    /// The homeserver keeps no presence: nothing is asked again, and every
    /// answer shown is cleared, so that none from before stays.
    fn disable(&mut self) {
        self.disabled = true;
        for (user, entry) in &mut self.entries {
            if entry
                .known
                .as_ref()
                .is_some_and(|k| k.presence != PresenceState::Unknown)
            {
                entry.known = Some(nothing_known());
                entry.stale = false;
                self.pending.extend(shown(user, entry));
            }
        }
    }

    /// Marks every answer stale: checks went unanswered for an [`OUTAGE`].
    fn expire(&mut self) {
        self.outage = true;
        for (user, entry) in &mut self.entries {
            if entry.known.is_some() && !entry.stale {
                entry.stale = true;
                self.pending.extend(shown(user, entry));
            }
        }
    }

    /// Adds a subscription's demand, and returns its ID.
    fn open(&mut self, shown: Vec<OwnedUserId>, roster: Vec<OwnedUserId>, now: Instant) -> u64 {
        let id = self.next_demand;
        self.next_demand += 1;
        self.uses += 1;
        let uses = self.uses;
        // A profile is a look the user asked for: an answer older than
        // `NUDGE_AFTER` is rechecked first, at the pace of every recheck.
        let profile = shown.len() <= PROFILE_USERS;
        for user in &shown {
            let entry = self.entries.entry(user.clone()).or_default();
            entry.used = uses;
            if profile {
                entry.nudge(now);
            }
        }
        self.demands.push((id, Demand { shown, roster }));
        id
    }

    /// Puts these users first in line; whether any of them now is.
    fn nudge(&mut self, users: impl IntoIterator<Item = OwnedUserId>, now: Instant) -> bool {
        let mut any = false;
        for user in users {
            let entry = self.entries.entry(user).or_default();
            entry.nudge(now);
            any |= entry.nudged;
        }
        any
    }

    /// Drops the answers about users nobody wants once there are too many.
    fn trim(&mut self, now: Instant) {
        if self.entries.len() <= KEPT {
            return;
        }
        let wanted: HashSet<OwnedUserId> = self.wanted().map(|(u, _)| u.clone()).collect();
        let mut unwanted: Vec<(u64, OwnedUserId)> = self
            .entries
            .iter()
            // A user asked about within the minute stays, so that asking
            // again is counted as a repeat.
            .filter(|(u, e)| {
                !wanted.contains(*u)
                    && !self.in_flight.contains(*u)
                    && e.attempted.is_none_or(|at| at + RECHECK.per <= now)
            })
            .map(|(u, e)| (e.used, u.clone()))
            .collect();
        unwanted.sort();
        let excess = self.entries.len() - KEPT;
        for (_, user) in unwanted.into_iter().take(excess) {
            self.entries.remove(&user);
        }
    }
}

/// A pause to `until`, or the one under way if it ends later.
fn extend(paused: Option<Instant>, until: Instant) -> Instant {
    paused.map_or(until, |p| p.max(until))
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
    /// The homeserver answered 404: nothing known about the user, as far as
    /// the account may know, unless they had presence (see
    /// [`NOT_FOUND_RETRY`]).
    NotFound,
    /// The homeserver keeps no presence.
    Disabled,
}

fn state_of(state: &SdkPresence) -> PresenceState {
    match state {
        SdkPresence::Online => PresenceState::Online,
        SdkPresence::Unavailable => PresenceState::Unavailable,
        SdkPresence::Offline => PresenceState::Offline,
        // Any other state the homeserver keeps for the user, such as busy
        // (MSC3026), shows as away from the keyboard: v1.9.x took the state
        // as it came, and showed such a user as there, not offline.
        _ => PresenceState::Unavailable,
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
        (404, _) => Outcome::NotFound,
        (403, _) => Outcome::Known(nothing_known()),
        (400, _) => Outcome::UserFailed,
        _ => Outcome::Failed,
    }
}

/// A presence request of the backend's own, sent over the HTTP client
/// directly: an error answer reaches the SDK's caller without its headers,
/// and a homeserver, or a proxy in front of it, may give the time to wait
/// in `Retry-After` alone. Each request is limited to [`CHECK_TIMEOUT`] and
/// never retried here. `body` makes it a change (`PUT`), else a read.
async fn presence_request(
    client: &Client,
    user: &UserId,
    body: Option<serde_json::Value>,
) -> Result<Vec<u8>, BackendError> {
    let token = client
        .access_token()
        .ok_or_else(|| BackendError::internal("no access token for a presence request"))?;
    let mut url = client.homeserver();
    url.path_segments_mut()
        .map_err(|()| BackendError::internal("the homeserver's URL takes no path"))?
        .pop_if_empty()
        .extend([
            "_matrix",
            "client",
            "v3",
            "presence",
            user.as_str(),
            "status",
        ]);
    let raw = client.http_client().raw();
    let request = match body {
        Some(body) => raw
            .put(url)
            .header("Content-Type", "application/json")
            .body(body.to_string()),
        None => raw.get(url),
    }
    .bearer_auth(token);
    let send = async {
        let response = request
            .send()
            .await
            .map_err(|e| crate::error::from_reqwest(&e))?;
        let status = response.status().as_u16();
        let retry_after = response
            .headers()
            .get("retry-after")
            .map(|value| value.as_bytes().to_vec());
        let bytes = response
            .bytes()
            .await
            .map_err(|e| crate::error::from_reqwest(&e))?;
        if (200..300).contains(&status) {
            Ok(bytes.to_vec())
        } else {
            Err(error_answer(status, retry_after.as_deref(), &bytes))
        }
    };
    futures_util::pin_mut!(send);
    let timeout = sleep(CHECK_TIMEOUT);
    futures_util::pin_mut!(timeout);
    match futures_util::future::select(send, timeout).await {
        Either::Left((result, _)) => result,
        Either::Right(_) => Err(BackendError::new(
            dirac_protocol::ErrorCode::Network,
            "the presence request timed out",
        )),
    }
}

/// The error a homeserver answered with: its code and message, and how
/// long it asked to wait, from the `Retry-After` header (a delay in
/// seconds, or a date) before the body's `retry_after_ms`, as the spec
/// has it.
fn error_answer(status: u16, retry_after: Option<&[u8]>, body: &[u8]) -> BackendError {
    use matrix_sdk::ruma::{api::error::RetryAfter, exports::http::HeaderValue};
    let json: serde_json::Value = serde_json::from_slice(body).unwrap_or_default();
    let from_header = retry_after
        .and_then(|value| HeaderValue::from_bytes(value).ok())
        .and_then(|value| RetryAfter::try_from(&value).ok())
        .map(|after| match after {
            RetryAfter::Delay(delay) => delay,
            RetryAfter::DateTime(when) => when
                .duration_since(matrix_sdk::ruma::time::SystemTime::now())
                .unwrap_or_default(),
        });
    let from_body = json["retry_after_ms"].as_u64().map(Duration::from_millis);
    let retry_after_ms = from_header
        .or(from_body)
        .map(|delay| delay.as_millis().min(u128::from(u32::MAX)) as u32);
    BackendError {
        code: dirac_protocol::ErrorCode::Matrix,
        message: json["error"]
            .as_str()
            .map_or_else(|| format!("HTTP {status}"), str::to_owned),
        matrix: Some(dirac_protocol::MatrixErrorInfo {
            errcode: json["errcode"].as_str().unwrap_or("M_UNKNOWN").to_owned(),
            status,
            retry_after_ms,
        }),
    }
}

async fn fetch(client: &Client, user: &UserId) -> Result<get_presence::v3::Response, BackendError> {
    let bytes = presence_request(client, user, None).await?;
    let json: serde_json::Value = serde_json::from_slice(&bytes)
        .map_err(|e| BackendError::internal(format!("a presence answer: {e}")))?;
    let state = json["presence"]
        .as_str()
        .ok_or_else(|| BackendError::internal(format!("a presence answer: {json}")))?;
    let mut response = get_presence::v3::Response::new(SdkPresence::from(state));
    #[allow(deprecated)]
    {
        response.status_msg = json["status_msg"].as_str().map(str::to_owned);
        response.currently_active = json["currently_active"].as_bool();
    }
    response.last_active_ago = json["last_active_ago"].as_u64().map(Duration::from_millis);
    Ok(response)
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
    /// Read before the account told anything: Synapse's bare `offline`
    /// means nothing then. The first tell reads it back again.
    Undecided,
    Done,
}

/// What the schedule needs to know of the account's own presence.
#[derive(Clone, Copy, Debug, Default)]
struct OwnView {
    /// The first check is to read the account's own presence back.
    probe: bool,
    /// Checks wait for the account's own state.
    hold: bool,
    /// The app is in the background: nothing is asked.
    background: bool,
}

/// The account's own presence, as the windows that show it want it.
#[derive(Default)]
struct Own {
    /// How many windows show the account.
    windows: usize,
    /// What the homeserver was last told, and when.
    told: Option<(PresenceState, Instant)>,
    /// Reading the account's own presence back, once, to find a homeserver
    /// that keeps none.
    probe: Probe,
    /// Whether the account's sync tells the homeserver its presence by
    /// itself (Tuwunel), once that is known.
    sync_tells: Option<bool>,
    paused_until: Option<Instant>,
    failures: u32,
}

impl Own {
    /// What the checks need to know: whether the first is the account's own
    /// read back, and whether they wait for the account's first tell, for
    /// however long it takes, so that a homeserver without presence costs no
    /// check of anyone else.
    fn view(&self, background: bool) -> OwnView {
        OwnView {
            background,
            probe: self.probe == Probe::NotDone,
            hold: self.probe == Probe::InFlight
                || (matches!(self.probe, Probe::NotDone | Probe::Undecided)
                    && self.told.is_none()
                    && self.windows > 0),
        }
    }

    /// Whether a tell of `state` is to be read back afterwards.
    fn probes_after(&self, state: PresenceState) -> bool {
        state != PresenceState::Offline && matches!(self.probe, Probe::NotDone | Probe::Undecided)
    }

    /// The state to tell: online while a window shows the account, hidden
    /// or not, and the account syncs. `Offline` means nothing is to be told
    /// (see [`own_due`]).
    fn wanted(&self, syncing: bool) -> PresenceState {
        if syncing && self.windows > 0 {
            PresenceState::Online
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
}

impl Drop for WindowGuard<'_> {
    fn drop(&mut self) {
        self.presence.own.lock().unwrap().windows -= 1;
        self.presence.own_wake.notify_one();
    }
}

impl Presence {
    fn demand(&self, shown: Vec<OwnedUserId>, roster: Vec<OwnedUserId>) -> DemandGuard<'_> {
        let id = self
            .schedule
            .lock()
            .unwrap()
            .open(shown, roster, Instant::now());
        self.wake.notify_one();
        DemandGuard { presence: self, id }
    }

    /// Puts these users first in line: they were active in an open list's
    /// room.
    fn nudge(&self, users: impl IntoIterator<Item = OwnedUserId>) {
        if self.schedule.lock().unwrap().nudge(users, Instant::now()) {
            self.wake.notify_one();
        }
    }

    /// Wakes the checks and the account's own state, to look at the app's
    /// background again.
    pub(crate) fn woken(&self) {
        self.wake.notify_one();
        self.own_wake.notify_one();
    }

    /// What is known about these users, for a snapshot.
    fn known<'u>(&self, users: impl IntoIterator<Item = &'u OwnedUserId>) -> Vec<UserPresence> {
        let mut schedule = self.schedule.lock().unwrap();
        // Nothing old shows as current, in a list opened again too.
        schedule.age(Instant::now());
        let mut seen = HashSet::new();
        users
            .into_iter()
            .filter(|u| seen.insert(*u))
            .filter_map(|u| shown(u, schedule.entries.get(u)?))
            .collect()
    }

    fn disabled(&self) {
        let cleared = {
            let mut schedule = self.schedule.lock().unwrap();
            schedule.disable();
            std::mem::take(&mut schedule.pending)
        };
        for answer in cleared {
            let _ = self.answers.send(answer);
        }
        self.own_shown.send_modify(|own| {
            own.disabled = true;
            own.presence = PresenceState::Unknown;
        });
        self.wake.notify_one();
        self.own_wake.notify_one();
    }
}

/// Runs the checks for as long as the account is active.
pub(crate) async fn check_task(active: Arc<Active>) {
    let presence = &active.presence;
    loop {
        let now = Instant::now();
        let own = presence.own.lock().unwrap().view(in_background());
        // Decided and counted under one lock: a check the account's own
        // state reads at the same time (`turn`) sees it.
        let (next, expired) = {
            let mut schedule = presence.schedule.lock().unwrap();
            let next = schedule.next(now, own);
            match &next {
                Next::Probe => schedule.fill.record(now),
                Next::Check(user, kind) => schedule.sent(user, *kind, now),
                Next::Until(_) | Next::Idle => {}
            }
            (next, std::mem::take(&mut schedule.pending))
        };
        for answer in expired {
            let _ = presence.answers.send(answer);
        }
        match next {
            Next::Probe => {
                presence.own.lock().unwrap().probe = Probe::InFlight;
                let probing = active.clone();
                spawn(async move {
                    probe(&probing).await;
                    probing.presence.wake.notify_one();
                });
            }
            Next::Check(user, kind) => {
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
                        schedule.trim(Instant::now());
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
            /// Whether the room's memberships may have changed, and who was
            /// active in it; `None` once its updates are over.
            Update(Option<(bool, Vec<OwnedUserId>)>),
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
                            Some((memberships_changed(&updates), active_in(&updates)))
                        }
                        Some(Ok(_)) => Some((false, Vec::new())),
                        Some(Err(broadcast::error::RecvError::Lagged(_))) => {
                            Some((true, Vec::new()))
                        }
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
                Woke::Update(Some((changed, active))) => {
                    roster_behind |= changed;
                    let own = room.as_ref().map(|room| room.own_user_id());
                    presence.nudge(active.into_iter().filter(|u| {
                        wanted.contains(u) && own.is_none_or(|own| own.as_str() != u.as_str())
                    }));
                }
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

    /// Whether a window shows the account now.
    pub(super) fn shown_in_a_window(&self) -> bool {
        self.presence.own.lock().unwrap().windows > 0
    }

    pub(super) async fn own_presence_stream(&self, emitter: &Emitter) -> crate::error::Result<()> {
        let presence = &self.presence;
        let _window = {
            presence.own.lock().unwrap().windows += 1;
            WindowGuard { presence }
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
    let mut sync_states = active.sync.state();
    // What the account's sync says, from its start (`activate`).
    let mut in_sync = PresenceState::Offline;
    loop {
        // A window replaced by another (a reload) changes nothing.
        sleep(OWN_SETTLE).await;
        // In the background (Android), the account is told nothing and its
        // sync says offline, so that the homeserver lets it go as it did
        // when Dirac 1.9's page was suspended; back in front, both return.
        let background = in_background();
        let syncing = matches!(sync_states.get(), SyncState::Running) && !background;
        let windows = presence.own.lock().unwrap().windows;
        let for_sync = sync_presence(if background { 0 } else { windows });
        if for_sync != in_sync {
            in_sync = for_sync;
            let _ = active
                .client
                .set_presence(sdk_state(for_sync), None, false)
                .await;
        }
        let now = Instant::now();
        let (wanted, told, paused, disabled, sync_tells) = {
            let own = presence.own.lock().unwrap();
            let schedule = presence.schedule.lock().unwrap();
            let paused = own
                .paused_until
                .filter(|until| *until > now)
                .max(schedule.paused(now));
            (
                own.wanted(syncing),
                own.told,
                paused,
                schedule.disabled,
                own.sync_tells,
            )
        };
        // Where the sync tells the state (Tuwunel), it is told once, until
        // that succeeds, and left to the sync afterwards.
        let due = if disabled || (sync_tells == Some(true) && told.is_some()) {
            None
        } else {
            own_due(told, wanted, now)
        };
        let due = match (due, paused) {
            (Some(due), Some(paused)) => Some(due.max(paused)),
            (due, _) => due,
        };
        if let Some(due) = due
            && due <= now
        {
            match sync_tells {
                None => learn_sync_tells(&active).await,
                Some(_) => tell(&active, wanted).await,
            }
            continue;
        }
        let woken = presence.own_wake.notified();
        let sync_changed = sync_states.next();
        futures_util::pin_mut!(woken, sync_changed);
        let changed = futures_util::future::select(woken, sync_changed);
        match due {
            Some(due) => {
                let slept = sleep(due.saturating_duration_since(now));
                futures_util::pin_mut!(slept);
                futures_util::future::select(changed, slept).await;
            }
            None => {
                changed.await;
            }
        }
    }
}

/// When the account's state is to be told next, if at all: at once the
/// first time, and again every [`HEARTBEAT`]. With no window open, or the
/// sync stopped, nothing is told at all: the homeserver's own timeout takes
/// the account offline, as it did when Dirac 1.9 stopped syncing.
fn own_due(
    told: Option<(PresenceState, Instant)>,
    wanted: PresenceState,
    now: Instant,
) -> Option<Instant> {
    match told {
        _ if wanted == PresenceState::Offline => None,
        None => Some(now),
        Some((_, at)) => Some(at + HEARTBEAT),
    }
}

/// What the account's sync says of its presence, for the homeservers that
/// take it from there (Tuwunel): online while a window shows the account,
/// hidden or not, as Dirac 1.9's sync was while it ran; offline for an
/// account no window shows, such as one signed in beside the one in view.
fn sync_presence(windows: usize) -> PresenceState {
    if windows > 0 {
        PresenceState::Online
    } else {
        PresenceState::Offline
    }
}

/// Whether a homeserver's answer at `/_tuwunel/server_version` names
/// Tuwunel, whose sliding sync applies the presence it carries.
fn names_tuwunel(answer: &serde_json::Value) -> bool {
    answer
        .get("name")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|name| name.eq_ignore_ascii_case("tuwunel"))
}

/// Learns, once, whether the account's sync tells its presence by itself:
/// Tuwunel's does (it names itself at `/_tuwunel/server_version`, which
/// other homeservers do not have). Then the state is told once, and the
/// heartbeat is left to the sync. A limit (429) pauses every presence
/// request, and the question is asked again after it; any other answer or
/// failure leaves it to the heartbeat.
async fn learn_sync_tells(active: &Active) {
    let presence = &active.presence;
    turn(presence).await;
    let mut url = active.client.homeserver();
    url.set_path("/_tuwunel/server_version");
    enum Learned {
        Tells(bool),
        Limited(Duration),
    }
    let ask = async {
        match active.client.http_client().raw().get(url).send().await {
            Ok(response) if response.status().as_u16() == 429 => {
                let retry_after = response
                    .headers()
                    .get("retry-after")
                    .map(|value| value.as_bytes().to_vec());
                let body = response.bytes().await.unwrap_or_default();
                match outcome_of_error(error_answer(429, retry_after.as_deref(), &body)) {
                    Outcome::Limited(pause) => Learned::Limited(pause),
                    _ => Learned::Limited(LIMITED),
                }
            }
            Ok(response) if response.status().is_success() => {
                Learned::Tells(response.bytes().await.is_ok_and(|bytes| {
                    serde_json::from_slice(&bytes).is_ok_and(|answer| names_tuwunel(&answer))
                }))
            }
            _ => Learned::Tells(false),
        }
    };
    futures_util::pin_mut!(ask);
    let timeout = sleep(CHECK_TIMEOUT);
    futures_util::pin_mut!(timeout);
    let tells = match futures_util::future::select(ask, timeout).await {
        Either::Left((Learned::Tells(tells), _)) => tells,
        Either::Left((Learned::Limited(pause), _)) => {
            let now = Instant::now();
            presence.schedule.lock().unwrap().limited(now + pause, now);
            presence.wake.notify_one();
            return;
        }
        Either::Right(_) => false,
    };
    presence.own.lock().unwrap().sync_tells = Some(tells);
    if tells {
        tracing::info!("the homeserver takes the account's presence from its sync");
    }
}

fn sdk_state(state: PresenceState) -> SdkPresence {
    match state {
        PresenceState::Online => SdkPresence::Online,
        PresenceState::Unavailable => SdkPresence::Unavailable,
        PresenceState::Offline | PresenceState::Unknown => SdkPresence::Offline,
    }
}

/// Whether the account's state is still to be told: a window shows the
/// account, its sync runs, and the app is not in the background.
fn still_wanted(active: &Active) -> bool {
    let syncing = matches!(active.sync.state().get(), SyncState::Running) && !in_background();
    active.presence.own.lock().unwrap().wanted(syncing) == PresenceState::Online
}

/// Tells the homeserver `state`, reading the account's presence first so
/// that its status message stays as it is now (Synapse and Continuwuity
/// clear one a change leaves out, and another client may have set it), and
/// afterwards reads the state back once to find a homeserver that keeps no
/// presence.
///
/// Whether the state is still wanted is looked at again right before the
/// read, which may have waited out a pause, and right before the change:
/// once the last window is gone, the sync stopped or the app went to the
/// background, nothing more is sent. A read that fails sends no change,
/// and neither does a pause the homeserver asked for while the read was
/// out; no status is kept from one tell to the next.
///
/// The API has no conditional change, and a change that leaves the status
/// out clears it, so what is left is the time between the homeserver
/// answering the read and taking the change, about one round trip: a
/// status set elsewhere in that time is put back to the one read.
async fn tell(active: &Active, state: PresenceState) {
    let presence = &active.presence;
    let client = &active.client;
    turn(presence).await;
    if !still_wanted(active) {
        return;
    }
    let status_msg = match fetch(client, &active.user_id).await {
        // Synapse answers a bare `offline` both when it keeps no presence
        // and for an account that never had any: telling and reading back
        // decides.
        #[allow(deprecated)]
        Ok(response) => response.status_msg.filter(|s| !s.is_empty()),
        Err(error) if error.matrix.as_ref().is_some_and(|m| m.status == 403) => {
            presence.disabled();
            return;
        }
        // Continuwuity's answer both for an account that never had presence
        // and for one that shares no room, its own included. In a room it
        // can only be the first, with no status to keep, and the change
        // gives the account a presence at last (its sliding sync never
        // does). In no room nobody can see the account's presence, and a
        // change would clear a status set elsewhere: nothing is told, and
        // it is looked at again a heartbeat later.
        Err(error)
            if error.matrix.as_ref().is_some_and(|m| m.status == 404)
                && !client.joined_rooms().is_empty() =>
        {
            None
        }
        Err(error) if error.matrix.as_ref().is_some_and(|m| m.status == 404) => {
            tracing::debug!("the account's own presence is not found, in no room: nothing told");
            presence.own.lock().unwrap().paused_until = Some(Instant::now() + HEARTBEAT);
            return;
        }
        Err(error) => {
            own_failed(presence, error);
            return;
        }
    };
    let read = Instant::now();
    if presence.schedule.lock().unwrap().paused(read).is_some() || !still_wanted(active) {
        // A limit came while the read was out, or the account is no longer
        // shown: the read is not followed by a change.
        return;
    }

    let mut body = serde_json::json!({ "presence": sdk_state(state).as_str() });
    if let Some(status_msg) = &status_msg {
        body["status_msg"] = status_msg.clone().into();
    }
    let result = presence_request(client, &active.user_id, Some(body)).await;
    tracing::debug!(
        window_ms = read.elapsed().as_millis(),
        "own presence read, then changed"
    );
    match result {
        Ok(_) => {
            let probe = {
                let mut own = presence.own.lock().unwrap();
                own.told = Some((state, Instant::now()));
                own.failures = 0;
                let probe = own.probes_after(state);
                if probe {
                    own.probe = Probe::InFlight;
                }
                probe
            };
            // Lists show the account as the homeserver answers for it, read
            // back right after the first tell: nothing made up here.
            presence.own_shown.send_modify(|own| own.presence = state);
            tracing::debug!(?state, "own presence told");
            if probe {
                turn(presence).await;
                self::probe(active).await;
            }
            presence.wake.notify_one();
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
/// keep to the pace of the others, and to the pause of a limit.
async fn turn(presence: &Presence) {
    loop {
        let now = Instant::now();
        let free = {
            let mut schedule = presence.schedule.lock().unwrap();
            let free = schedule
                .fill
                .free_at(FILL, now)
                .max(schedule.paused(now).unwrap_or(now));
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
    let told = presence.own.lock().unwrap().told.map(|(state, _)| state);
    let (outcome, after) = read_back(told, result);
    tracing::debug!(?outcome, ?after, "own presence read back");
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
    presence.own.lock().unwrap().probe = after;
}

/// What reading the account's own presence back came to, and where that
/// leaves the probe.
fn read_back(
    told: Option<PresenceState>,
    result: Result<get_presence::v3::Response, BackendError>,
) -> (Outcome, Probe) {
    let told_active = matches!(
        told,
        Some(PresenceState::Online | PresenceState::Unavailable)
    );
    match result {
        Ok(response)
            if response.presence == SdkPresence::Offline && response.last_active_ago.is_none() =>
        {
            let outcome = Outcome::Known(known_of(response));
            if told_active {
                (Outcome::Disabled, Probe::Done)
            } else {
                // Nothing told yet: an account that never had presence
                // reads the same. The first tell decides.
                (outcome, Probe::Undecided)
            }
        }
        Ok(response) => (Outcome::Known(known_of(response)), Probe::Done),
        Err(error) if error.matrix.as_ref().is_some_and(|m| m.status == 403) => {
            (Outcome::Disabled, Probe::Done)
        }
        // A failure leaves it to be done again; a limit pauses the checks.
        Err(error) => {
            let outcome = outcome_of_error(error);
            let after = if matches!(outcome, Outcome::Failed | Outcome::Limited(_)) {
                Probe::NotDone
            } else {
                Probe::Done
            };
            (outcome, after)
        }
    }
}

/// A request of the account's own failed: a limit pauses every presence
/// request of the account for as long as the homeserver asked; anything
/// else backs the account's own off.
fn own_failed(presence: &Presence, error: BackendError) {
    let now = Instant::now();
    tracing::debug!(%error, "could not tell the own presence");
    if let Outcome::Limited(pause) = outcome_of_error(error) {
        presence.schedule.lock().unwrap().limited(now + pause, now);
        presence.wake.notify_one();
    } else {
        let mut own = presence.own.lock().unwrap();
        own.failures = own.failures.saturating_add(1);
        own.paused_until = Some(now + backoff(own.failures, FIRST_BACKOFF));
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

/// Who was active in a sync's update of a room: the senders of its new
/// events, who is typing, and who sent a receipt.
fn active_in(updates: &matrix_sdk::sync::JoinedRoomUpdate) -> Vec<OwnedUserId> {
    #[derive(serde::Deserialize)]
    struct Sent {
        sender: OwnedUserId,
    }
    let mut active: Vec<OwnedUserId> = updates
        .timeline
        .events
        .iter()
        .filter_map(|e| serde_json::from_str::<Sent>(e.raw().json().get()).ok())
        .map(|e| e.sender)
        .collect();
    for event in &updates.ephemeral {
        active.extend(ephemeral_users(event.json().get()));
    }
    active.sort();
    active.dedup();
    active
}

/// The users named by a typing notice or a receipt.
fn ephemeral_users(json: &str) -> Vec<OwnedUserId> {
    #[derive(serde::Deserialize)]
    struct Ephemeral {
        #[serde(rename = "type")]
        event_type: String,
        #[serde(default)]
        content: serde_json::Value,
    }
    let Ok(event) = serde_json::from_str::<Ephemeral>(json) else {
        return Vec::new();
    };
    let names: Vec<&str> = match event.event_type.as_str() {
        "m.typing" => event.content["user_ids"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|u| u.as_str())
            .collect(),
        // Event ID → receipt type → user ID.
        "m.receipt" => event
            .content
            .as_object()
            .into_iter()
            .flat_map(|events| events.values())
            .filter_map(|types| types.as_object())
            .flat_map(|types| types.values())
            .filter_map(|users| users.as_object())
            .flat_map(|users| users.keys().map(String::as_str))
            .collect(),
        _ => Vec::new(),
    };
    names
        .into_iter()
        .filter_map(|u| OwnedUserId::try_from(u).ok())
        .collect()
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
        schedule.open(shown, roster, Instant::now())
    }

    fn number(user: &UserId) -> usize {
        user.localpart()[1..].parse().unwrap()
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
    fn rechecks_keep_to_the_pace_and_reach_everyone() {
        let mut schedule = Schedule::default();
        let roster: Vec<_> = (0..40).map(user).collect();
        let shown: Vec<_> = (0..20).map(user).collect();
        demand(&mut schedule, shown, roster);
        // Even users are online: ten online rows in view are due every
        // 30 s, more than the pace allows on their own.
        let answer = |u: &UserId| {
            state(if number(u).is_multiple_of(2) {
                PresenceState::Online
            } else {
                PresenceState::Offline
            })
        };
        let start = Instant::now();
        // Due together 31 times a minute, against 6 allowed: everyone waits
        // about five times their interval, the offline members out of view
        // most (10 min, so about 50).
        let sent = run(&mut schedule, start, Duration::from_secs(90 * 60), answer);
        let rechecks: Vec<_> = sent.iter().filter(|s| s.2 == Kind::Recheck).collect();
        assert!(most_in_any(&sent, Kind::Recheck, Duration::from_secs(60)) <= RECHECK.max);
        // Rechecks and fills together keep to the pace of a second.
        let all: Vec<_> = sent
            .iter()
            .map(|(at, user, _)| (*at, user.clone(), Kind::Fill))
            .collect();
        assert!(most_in_any(&all, Kind::Fill, Duration::from_secs(1)) <= FILL.max);
        assert!(
            rechecks.len() <= 540 && rechecks.len() >= 520,
            "{}",
            rechecks.len()
        );
        // Every user is rechecked, shown or not, online or not; users shown
        // and online the most.
        let count = |n: usize| rechecks.iter().filter(|s| number(&s.1) == n).count();
        for n in 0..40 {
            assert!(count(n) >= 1, "user {n} was never rechecked");
        }
        assert!(count(0) > count(1), "{} {}", count(0), count(1));
        assert!(count(1) > count(21), "{} {}", count(1), count(21));
        assert!(count(20) > count(21), "{} {}", count(20), count(21));
        // Users seen online are rechecked before those seen offline.
        let first_round: Vec<usize> = rechecks[..6].iter().map(|s| number(&s.1)).collect();
        assert!(
            first_round.iter().all(|n| n.is_multiple_of(2)),
            "{first_round:?}"
        );
    }

    #[test]
    fn a_profile_opened_over_a_busy_list_goes_first() {
        let mut schedule = Schedule::default();
        let roster: Vec<_> = (0..300).map(user).collect();
        let shown: Vec<_> = (0..20).map(user).collect();
        demand(&mut schedule, shown, roster);
        let answer = |u: &UserId| {
            state(if number(u) < 20 {
                PresenceState::Online
            } else {
                PresenceState::Offline
            })
        };
        let start = Instant::now();
        let sent = run(&mut schedule, start, Duration::from_secs(5 * 60), answer);
        let later = start + sent.last().unwrap().0 + Duration::from_millis(1);
        // The profile of a member answered for minutes ago, out of view.
        schedule.open(vec![user(250)], vec![], later);
        let sent = run(&mut schedule, later, Duration::from_secs(60), answer);
        // First of the rechecks, counted with them: no sooner than the pace
        // of a minute allows.
        let first = sent.first().expect("something is checked");
        assert_eq!(first.1, user(250));
        assert_eq!(first.2, Kind::Recheck);
        assert!(first.0 <= RECHECK.per, "{:?}", first.0);
        assert!(most_in_any(&sent, Kind::Recheck, RECHECK.per) <= RECHECK.max);
        // Opened again at once, it costs nothing.
        let again = later + first.0 + Duration::from_secs(5);
        schedule.open(vec![user(250)], vec![], again);
        let sent = run(&mut schedule, again, Duration::from_secs(5), answer);
        assert!(sent.iter().all(|s| s.1 != user(250)), "{sent:?}");
    }

    #[test]
    fn a_member_active_in_the_room_goes_first() {
        let mut schedule = Schedule::default();
        let roster: Vec<_> = (0..300).map(user).collect();
        demand(&mut schedule, (0..20).map(user).collect(), roster);
        let online = std::cell::RefCell::new(HashSet::new());
        let answer = |u: &UserId| {
            state(if number(u) < 20 || online.borrow().contains(&number(u)) {
                PresenceState::Online
            } else {
                PresenceState::Offline
            })
        };
        let start = Instant::now();
        let sent = run(&mut schedule, start, Duration::from_secs(5 * 60), answer);
        let at = start + sent.last().unwrap().0 + Duration::from_millis(1);
        // Member 200, out of view and last seen offline, writes.
        online.borrow_mut().insert(200);
        assert!(schedule.nudge([user(200)], at));
        let sent = run(&mut schedule, at, Duration::from_secs(60), answer);
        let first = sent.first().expect("something is checked");
        // First of the rechecks, as soon as the pace of a minute allows.
        assert_eq!(first.1, user(200));
        assert!(first.0 <= RECHECK.per, "{:?}", first.0);
        assert_eq!(
            schedule.entries[&user(200)]
                .known
                .as_ref()
                .unwrap()
                .presence,
            PresenceState::Online
        );
        // Writing again at once costs nothing more.
        let soon = at + first.0 + Duration::from_secs(1);
        assert!(!schedule.nudge([user(200)], soon));
    }

    #[test]
    fn a_member_active_during_a_long_first_sweep_is_rechecked_beside_it() {
        let mut schedule = Schedule::default();
        // Member 5 was answered for before, offline.
        let before = demand(&mut schedule, vec![user(5)], vec![]);
        let start = Instant::now();
        run(&mut schedule, start, Duration::from_secs(1), |_| {
            state(PresenceState::Offline)
        });
        schedule.demands.retain(|(id, _)| *id != before);
        // A list of 300 opens: a sweep of more than a minute. Member 5
        // writes a minute later, while it is under way.
        let opened = start + Duration::from_secs(60);
        demand(&mut schedule, vec![], (0..300).map(user).collect());
        let early = run(&mut schedule, opened, Duration::from_secs(2), |_| {
            state(PresenceState::Offline)
        });
        let wrote = opened + Duration::from_secs(2);
        assert!(schedule.nudge([user(5)], wrote));
        let sent = run(&mut schedule, wrote, Duration::from_secs(80), |u| {
            state(if *u == user(5) {
                PresenceState::Online
            } else {
                PresenceState::Offline
            })
        });
        let fills: Vec<_> = sent.iter().filter(|s| s.2 == Kind::Fill).collect();
        let recheck = sent
            .iter()
            .find(|s| s.1 == user(5))
            .expect("member 5 is rechecked");
        assert_eq!(recheck.2, Kind::Recheck);
        assert!(recheck.0 <= Duration::from_secs(1), "{:?}", recheck.0);
        assert!(
            recheck.0 < fills[fills.len() / 2].0,
            "long before the sweep ends"
        );
        // The sweep goes on beside it, at the pace of a second, and reaches
        // everyone else.
        assert_eq!(early.len() + fills.len(), 299);
        assert!(most_in_any(&sent, Kind::Fill, Duration::from_secs(1)) <= FILL.max);
    }

    #[test]
    fn answers_not_refreshed_through_an_outage_stop_being_current() {
        for failure in [Outcome::Failed, Outcome::Limited(Duration::from_secs(600))] {
            let failure = std::cell::RefCell::new(Some(failure));
            let mut schedule = Schedule::default();
            demand(
                &mut schedule,
                (0..3).map(user).collect(),
                (0..10).map(user).collect(),
            );
            let start = Instant::now();
            run(&mut schedule, start, Duration::from_secs(5), |_| {
                state(PresenceState::Online)
            });
            assert!(schedule.entries.values().all(|e| !e.stale));
            // The homeserver stops answering: the answers stay, current,
            // for a while, then none of them is.
            let down = start + Duration::from_secs(5);
            let failing = |_: &UserId| match &*failure.borrow() {
                Some(Outcome::Limited(pause)) => Outcome::Limited(*pause),
                _ => Outcome::Failed,
            };
            run(&mut schedule, down, Duration::from_secs(60), failing);
            assert!(schedule.entries.values().any(|e| !e.stale));
            assert!(schedule.pending.is_empty());
            run(
                &mut schedule,
                down + Duration::from_secs(60),
                Duration::from_secs(90),
                failing,
            );
            assert!(
                schedule
                    .entries
                    .values()
                    .all(|e| e.stale && e.known.is_some())
            );
            let expired: HashSet<_> = schedule.pending.iter().map(|p| p.user_id.clone()).collect();
            assert!(expired.len() >= 8, "{expired:?}");
            assert!(schedule.pending.iter().all(|p| p.stale));
            // Back: an answer is current again.
            failure.borrow_mut().take();
            let back = down + Duration::from_secs(20 * 60);
            run(&mut schedule, back, Duration::from_secs(5), |_| {
                state(PresenceState::Online)
            });
            assert!(schedule.entries.values().any(|e| !e.stale));
            assert!(!schedule.outage);
        }
    }

    #[test]
    fn old_answers_are_rechecked_at_the_pace_when_a_list_opens() {
        let mut schedule = Schedule::default();
        let roster: Vec<_> = (0..50).map(user).collect();
        let first = demand(&mut schedule, vec![], roster.clone());
        let start = Instant::now();
        run(&mut schedule, start, Duration::from_secs(20), |_| {
            state(PresenceState::Offline)
        });
        schedule.demands.retain(|(id, _)| *id != first);
        // The list opens again eleven minutes later: everyone is overdue,
        // and rechecked at the pace of a minute, still shown meanwhile.
        let later = start + Duration::from_secs(11 * 60);
        schedule.open(vec![], roster, later);
        assert!(schedule.entries[&user(7)].known.is_some());
        let sent = run(&mut schedule, later, Duration::from_secs(90), |_| {
            state(PresenceState::Offline)
        });
        assert!(sent.iter().all(|s| s.2 == Kind::Recheck), "{sent:?}");
        assert!(sent.len() >= RECHECK.max, "{sent:?}");
        assert!(most_in_any(&sent, Kind::Recheck, RECHECK.per) <= RECHECK.max);
    }

    #[test]
    fn typing_and_receipts_name_who_is_active() {
        let typing = r#"{"type":"m.typing","content":{"user_ids":["@a:x.org","@b:x.org"]}}"#;
        let receipt = r#"{"type":"m.receipt","content":{"$e":{"m.read":{"@c:x.org":{"ts":1}},"m.read.private":{"@d:x.org":{}}}}}"#;
        let other = r#"{"type":"m.other","content":{"user_ids":["@e:x.org"]}}"#;
        let names = |json| -> Vec<String> {
            ephemeral_users(json)
                .into_iter()
                .map(|u| u.to_string())
                .collect()
        };
        assert_eq!(names(typing), ["@a:x.org", "@b:x.org"]);
        let mut read = names(receipt);
        read.sort();
        assert_eq!(read, ["@c:x.org", "@d:x.org"]);
        assert!(names(other).is_empty());
        assert!(names("not json").is_empty());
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
    fn a_limit_is_never_shortened_nor_cut_short() {
        let mut schedule = Schedule::default();
        demand(&mut schedule, vec![], (0..50).map(user).collect());
        let start = Instant::now();
        let hours = Duration::from_secs(2 * 60 * 60);
        let first = match schedule.next(start, OwnView::default()) {
            Next::Check(user, kind) => {
                schedule.sent(&user, kind, start);
                user
            }
            other => panic!("{other:?}"),
        };
        let second = match schedule.next(start + FILL.gap, OwnView::default()) {
            Next::Check(user, kind) => {
                schedule.sent(&user, kind, start + FILL.gap);
                user
            }
            other => panic!("{other:?}"),
        };
        // Two hours, as long as the homeserver asks; then a shorter answer
        // to a check that was under way.
        schedule.answered(&first, Outcome::Limited(hours), start);
        schedule.answered(&second, Outcome::Limited(Duration::from_secs(10)), start);
        schedule.answered(&second, Outcome::Failed, start);
        // Woken once on the way, to mark the answers stale (`OUTAGE`).
        assert_eq!(
            schedule.next(start + Duration::from_secs(60), OwnView::default()),
            Next::Until(start + OUTAGE)
        );
        match schedule.next(start + OUTAGE, OwnView::default()) {
            Next::Until(at) => assert!(at >= start + hours, "{:?}", at - start),
            other => panic!("{other:?}"),
        }
        match schedule.next(start + hours, OwnView::default()) {
            Next::Check(..) => {}
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn the_account_s_own_limit_pauses_every_check() {
        let presence = Presence::default();
        presence
            .schedule
            .lock()
            .unwrap()
            .open(vec![], vec![user(1)], Instant::now());
        let limited = BackendError {
            code: ErrorCode::Matrix,
            message: "Slow down".to_owned(),
            matrix: Some(dirac_protocol::MatrixErrorInfo {
                errcode: "M_LIMIT_EXCEEDED".to_owned(),
                status: 429,
                retry_after_ms: Some(60 * 60 * 1000),
            }),
        };
        let start = Instant::now();
        own_failed(&presence, limited);
        let mut schedule = presence.schedule.lock().unwrap();
        // Nothing is asked for the hour; woken once on the way, to mark the
        // answers stale (`OUTAGE`).
        let mut now = start + Duration::from_secs(1);
        while now < start + Duration::from_secs(3599) {
            match schedule.next(now, OwnView::default()) {
                Next::Until(at) => now = at.max(now + Duration::from_millis(1)),
                other => panic!("{other:?} at {:?}", now - start),
            }
        }
        // The account's own requests wait for it too (`turn`).
        assert!(schedule.paused(start).unwrap() >= start + Duration::from_secs(3599));
        assert!(presence.own.lock().unwrap().paused_until.is_none());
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

    /// Tuwunel's answer to a check that crosses the user's own change.
    fn not_found() -> Outcome {
        outcome_of_error(BackendError {
            code: ErrorCode::Matrix,
            message: "M_NOT_FOUND: Not found in database".to_owned(),
            matrix: Some(dirac_protocol::MatrixErrorInfo {
                errcode: "M_NOT_FOUND".to_owned(),
                status: 404,
                retry_after_ms: None,
            }),
        })
    }

    #[test]
    fn a_404_about_someone_with_presence_is_asked_again_soon() {
        let mut schedule = Schedule::default();
        let start = Instant::now();
        let alice = user(1);
        demand(&mut schedule, vec![alice.clone()], vec![]);
        schedule.sent(&alice, Kind::Fill, start);
        schedule.answered(&alice, state(PresenceState::Online), start);

        // The recheck crosses her change: she still shows as she was, and
        // is asked again within seconds, not minutes.
        let later = start + DUE_ACTIVE;
        assert_eq!(
            schedule.next(later, OwnView::default()),
            Next::Check(alice.clone(), Kind::Recheck)
        );
        schedule.sent(&alice, Kind::Recheck, later);
        assert!(schedule.answered(&alice, not_found(), later).is_none());
        let again = match schedule.next(later, OwnView::default()) {
            Next::Until(at) => at,
            other => panic!("{other:?}"),
        };
        assert!(again >= later + NOT_FOUND_RETRY.mul_f64(0.79), "{again:?}");
        assert!(again <= later + NOT_FOUND_RETRY.mul_f64(1.21), "{again:?}");
        assert_eq!(
            schedule.next(again, OwnView::default()),
            Next::Check(alice.clone(), Kind::Recheck)
        );
        schedule.sent(&alice, Kind::Recheck, again);
        let shown = schedule
            .answered(&alice, state(PresenceState::Unavailable), again)
            .unwrap();
        assert_eq!(shown.presence, PresenceState::Unavailable);
        assert!(!shown.stale);

        // A 404 that persists is nothing known after a few tries, a
        // bounded number, and she is then due as anyone unknown.
        let mut now = again + DUE_ACTIVE;
        let mut tries = 0;
        let cleared = loop {
            match schedule.next(now, OwnView::default()) {
                Next::Check(user, kind) => {
                    schedule.sent(&user, kind, now);
                    tries += 1;
                    if let Some(shown) = schedule.answered(&user, not_found(), now) {
                        break shown;
                    }
                }
                Next::Until(at) => now = at,
                Next::Idle => panic!("idle"),
                Next::Probe => unreachable!(),
            }
            assert!(tries <= NOT_FOUND_RETRIES + 1, "asked {tries} times");
        };
        assert_eq!(tries, NOT_FOUND_RETRIES + 1);
        assert_eq!(cleared.presence, PresenceState::Unknown);
        assert!(
            now <= again + DUE_ACTIVE + Duration::from_secs(20),
            "{:?}",
            now - again
        );
        match schedule.next(now, OwnView::default()) {
            Next::Until(at) => assert_eq!(at, now + DUE_UNKNOWN),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_404_about_someone_never_known_is_nothing_known_at_once() {
        let mut schedule = Schedule::default();
        let start = Instant::now();
        let alice = user(1);
        demand(&mut schedule, vec![alice.clone()], vec![user(2)]);
        let sent = run(&mut schedule, start, Duration::from_secs(9 * 60), |_| {
            not_found()
        });
        // Each asked once: a 404 for someone who never had presence is
        // Continuwuity's answer for someone who never set any.
        assert_eq!(sent.len(), 2, "{sent:?}");
        let shown = schedule.entries[&alice].known.clone().unwrap();
        assert_eq!(shown.presence, PresenceState::Unknown);
    }

    #[test]
    fn a_homeserver_found_without_presence_clears_what_was_shown() {
        let mut schedule = Schedule::default();
        demand(&mut schedule, vec![], (0..5).map(user).collect());
        run(&mut schedule, Instant::now(), Duration::from_secs(5), |u| {
            state(if number(u) < 3 {
                PresenceState::Online
            } else {
                PresenceState::Unknown
            })
        });
        assert!(schedule.pending.is_empty());
        // Found out later (the account's own presence read back): every
        // badge shown from before goes.
        schedule.disable();
        let cleared: HashSet<_> = schedule.pending.iter().map(|p| p.user_id.clone()).collect();
        assert_eq!(cleared.len(), 3, "{cleared:?}");
        assert!(
            schedule
                .pending
                .iter()
                .all(|p| p.presence == PresenceState::Unknown)
        );
        assert!(
            schedule
                .entries
                .values()
                .all(|e| e.known.as_ref().unwrap().presence == PresenceState::Unknown)
        );
        assert_eq!(
            schedule.next(Instant::now(), OwnView::default()),
            Next::Idle
        );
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
            background: false,
        };
        match schedule.next(start, hold) {
            Next::Until(at) => assert!(at <= start + Duration::from_millis(250)),
            other => panic!("{other:?}"),
        }
        // For as long as the first tell takes: a slow or failing one too.
        match schedule.next(start + Duration::from_secs(120), hold) {
            Next::Until(at) => assert!(at <= start + Duration::from_secs(121)),
            other => panic!("{other:?}"),
        }
        let told = OwnView {
            probe: true,
            hold: false,
            background: false,
        };
        assert_eq!(schedule.next(start, told), Next::Probe);
        let done = OwnView::default();
        assert_eq!(schedule.next(start, done), Next::Check(user(1), Kind::Fill));
    }

    #[test]
    fn the_own_state_is_online_while_a_window_shows_it_and_the_account_syncs() {
        let mut own = Own::default();
        // No window: nothing to tell.
        assert_eq!(own.wanted(true), PresenceState::Offline);
        // A window, in view or hidden, and however long nobody used it:
        // online, as Dirac 1.9 was while it synced. Nothing is told when
        // the sync stops (Android pausing it in the background).
        own.windows = 1;
        assert_eq!(own.wanted(true), PresenceState::Online);
        assert_eq!(own.wanted(false), PresenceState::Offline);
        own.windows = 2;
        assert_eq!(own.wanted(true), PresenceState::Online);
    }

    #[test]
    fn the_own_state_is_told_at_once_then_every_heartbeat_and_never_offline() {
        let now = Instant::now();
        assert_eq!(own_due(None, PresenceState::Offline, now), None);
        assert_eq!(own_due(None, PresenceState::Online, now), Some(now));
        let online = Some((PresenceState::Online, now - Duration::from_secs(2)));
        assert_eq!(
            own_due(online, PresenceState::Online, now),
            Some(now + Duration::from_secs(23))
        );
        // No window, or the sync stopped: nothing is told, neither offline
        // nor the heartbeat; the homeserver's own timeout decides.
        assert_eq!(own_due(online, PresenceState::Offline, now), None);
        // Syncing again long after: told at once.
        let long_ago = Some((PresenceState::Online, now - Duration::from_secs(600)));
        assert!(own_due(long_ago, PresenceState::Online, now).unwrap() <= now);
    }

    #[test]
    fn the_sync_says_online_only_for_an_account_a_window_shows() {
        assert_eq!(sync_presence(0), PresenceState::Offline);
        assert_eq!(sync_presence(1), PresenceState::Online);
        assert_eq!(sync_presence(3), PresenceState::Online);
    }

    #[test]
    fn only_tuwunel_takes_the_presence_from_the_sync() {
        let answer = |json: &str| names_tuwunel(&serde_json::from_str(json).unwrap());
        assert!(answer(r#"{"name":"Tuwunel","version":"2.1.0"}"#));
        assert!(!answer(r#"{"name":"continuwuity","version":"26.11.0"}"#));
        assert!(!answer(r#"{"errcode":"M_UNRECOGNIZED"}"#));
        assert!(!answer("null"));
    }

    #[test]
    fn nothing_of_others_is_asked_in_the_background() {
        let mut schedule = Schedule::default();
        demand(&mut schedule, vec![user(1)], (0..10).map(user).collect());
        let own = Own {
            windows: 1,
            told: Some((PresenceState::Online, Instant::now())),
            probe: Probe::Done,
            ..Default::default()
        };
        let now = Instant::now();
        assert_eq!(schedule.next(now, own.view(true)), Next::Idle);
        assert_eq!(
            schedule.next(now, own.view(false)),
            Next::Check(user(1), Kind::Fill)
        );
    }

    #[test]
    fn checks_wait_for_a_first_tell_that_failed() {
        // The first tell failed and waits out its pause.
        let mut own = Own {
            windows: 1,
            paused_until: Some(Instant::now() + Duration::from_secs(30)),
            failures: 1,
            ..Default::default()
        };
        assert!(own.view(false).hold);
        // Told: the read back goes first, then the rest.
        own.told = Some((PresenceState::Online, Instant::now()));
        assert!(!own.view(false).hold);
        assert!(own.view(false).probe);
    }

    #[test]
    fn a_bare_offline_read_before_anything_was_told_decides_nothing() {
        let bare = || Ok(get_presence::v3::Response::new(SdkPresence::Offline));
        // Read by the first check, before the account told anything.
        let (outcome, after) = read_back(None, bare());
        assert!(matches!(outcome, Outcome::Known(_)), "{outcome:?}");
        assert_eq!(after, Probe::Undecided);
        let mut own = Own {
            probe: after,
            ..Own::default()
        };
        // No list probes it again; a window waits for its tell, which reads
        // it back.
        assert!(!own.view(false).probe);
        own.windows = 1;
        assert!(own.view(false).hold);
        assert!(own.probes_after(PresenceState::Online));
        assert!(!own.probes_after(PresenceState::Offline));
        // Read after telling online: the homeserver keeps nothing.
        let (outcome, after) = read_back(Some(PresenceState::Online), bare());
        assert!(matches!(outcome, Outcome::Disabled), "{outcome:?}");
        assert_eq!(after, Probe::Done);
        // An account that had presence once.
        let mut seen = get_presence::v3::Response::new(SdkPresence::Offline);
        seen.last_active_ago = Some(Duration::from_secs(600));
        let (outcome, after) = read_back(Some(PresenceState::Online), Ok(seen));
        assert!(matches!(outcome, Outcome::Known(_)), "{outcome:?}");
        assert_eq!(after, Probe::Done);
    }

    #[test]
    fn a_state_of_the_homeserver_s_own_shows_the_user_as_there() {
        assert_eq!(state_of(&SdkPresence::Online), PresenceState::Online);
        assert_eq!(state_of(&SdkPresence::Offline), PresenceState::Offline);
        assert_eq!(
            state_of(&SdkPresence::Unavailable),
            PresenceState::Unavailable
        );
        for other in ["org.matrix.msc3026.busy", "busy", "dnd"] {
            assert_eq!(
                state_of(&SdkPresence::from(other)),
                PresenceState::Unavailable,
                "{other}"
            );
        }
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
            Outcome::NotFound
        ));
        assert!(matches!(
            outcome_of_error(error(403, "M_FORBIDDEN", "not in a room", None)),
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
    fn a_look_after_a_failed_first_one_is_a_repeat_held_to_the_minute() {
        let mut schedule = Schedule::default();
        let users: Vec<_> = (0..8).map(user).collect();
        demand(&mut schedule, users.clone(), vec![]);
        let failed = std::sync::Mutex::new(HashSet::new());
        let sent = run(
            &mut schedule,
            Instant::now(),
            Duration::from_secs(5 * 60),
            |u| {
                if failed.lock().unwrap().insert(u.to_owned()) {
                    Outcome::UserFailed
                } else {
                    state(PresenceState::Online)
                }
            },
        );
        let mut first = HashSet::new();
        for (at, user, kind) in &sent {
            if first.insert(user.clone()) {
                assert_eq!(*kind, Kind::Fill, "{user} at {at:?}");
            } else {
                assert_eq!(*kind, Kind::Recheck, "{user} again at {at:?}");
            }
        }
        assert!(sent.len() > users.len(), "{sent:?}");
        assert!(most_in_any(&sent, Kind::Recheck, Duration::from_secs(60)) <= RECHECK.max);
    }

    #[test]
    fn a_user_asked_about_within_the_minute_is_kept_past_the_limit() {
        let mut schedule = Schedule::default();
        let start = Instant::now();
        let id = demand(&mut schedule, vec![user(0)], vec![]);
        let Next::Check(asked, kind) = schedule.next(start, OwnView::default()) else {
            panic!("a check");
        };
        schedule.sent(&asked, kind, start);
        schedule.answered(&asked, Outcome::UserFailed, start);
        schedule.demands.retain(|(d, _)| *d != id);
        // More users than are kept, each wanted later than the first.
        let later = || Entry {
            used: 100,
            ..Entry::default()
        };
        for n in 1..=KEPT {
            schedule.entries.insert(user(n), later());
        }
        schedule.trim(start + Duration::from_secs(1));
        assert!(schedule.entries.contains_key(&user(0)));
        // A minute on, it is the first to go.
        schedule.entries.insert(user(KEPT + 1), later());
        schedule.trim(start + RECHECK.per);
        assert!(!schedule.entries.contains_key(&user(0)));
    }

    #[test]
    fn an_answer_after_presence_was_found_off_is_dropped() {
        let mut schedule = Schedule::default();
        let start = Instant::now();
        demand(&mut schedule, vec![user(1), user(2)], vec![]);
        let mut asked = Vec::new();
        for at in [start, start + FILL.gap] {
            let Next::Check(u, kind) = schedule.next(at, OwnView::default()) else {
                panic!("a check");
            };
            schedule.sent(&u, kind, at);
            asked.push(u);
        }
        assert!(
            schedule
                .answered(&asked[0], Outcome::Disabled, start)
                .is_none()
        );
        let late = schedule.answered(&asked[1], state(PresenceState::Online), start);
        assert!(late.is_none(), "{late:?}");
        assert!(
            schedule.entries.values().all(|e| e
                .known
                .as_ref()
                .is_none_or(|k| k.presence == PresenceState::Unknown)),
            "a late answer was kept"
        );
    }

    #[test]
    fn the_account_s_own_limit_counts_toward_an_outage() {
        let presence = Presence::default();
        let start = Instant::now();
        {
            let mut schedule = presence.schedule.lock().unwrap();
            schedule.open(vec![user(1)], vec![], start);
            let Next::Check(u, kind) = schedule.next(start, OwnView::default()) else {
                panic!("a check");
            };
            schedule.sent(&u, kind, start);
            schedule.answered(&u, state(PresenceState::Online), start);
        }
        let limited = BackendError {
            code: ErrorCode::Matrix,
            message: "Slow down".to_owned(),
            matrix: Some(dirac_protocol::MatrixErrorInfo {
                errcode: "M_LIMIT_EXCEEDED".to_owned(),
                status: 429,
                retry_after_ms: Some(60 * 60 * 1000),
            }),
        };
        own_failed(&presence, limited);
        let mut schedule = presence.schedule.lock().unwrap();
        schedule.next(Instant::now() + OUTAGE, OwnView::default());
        assert!(schedule.entries[&user(1)].stale);
        assert!(schedule.pending.iter().any(|p| p.stale));
    }

    #[test]
    fn answers_stop_being_current_after_a_quarter_hour() {
        let mut schedule = Schedule::default();
        let start = Instant::now();
        let id = demand(&mut schedule, vec![user(1)], vec![]);
        run(&mut schedule, start, Duration::from_secs(1), |_| {
            state(PresenceState::Online)
        });
        // The list closes; the answer is kept, current for a while.
        schedule.demands.retain(|(d, _)| *d != id);
        assert_eq!(
            schedule.age(start + Duration::from_secs(60)),
            Some(start + CURRENT_FOR)
        );
        assert!(!schedule.entries[&user(1)].stale);
        // Opened again later, it shows the answer as old.
        schedule.age(start + CURRENT_FOR + Duration::from_secs(1));
        assert!(schedule.entries[&user(1)].stale);
        assert!(schedule.pending.iter().any(|p| p.stale));
        // An open list is woken to show it.
        let mut schedule = Schedule::default();
        demand(&mut schedule, vec![], vec![user(1)]);
        run(&mut schedule, start, Duration::from_secs(1), |_| {
            state(PresenceState::Offline)
        });
        match schedule.next(start + Duration::from_secs(2), OwnView::default()) {
            Next::Until(at) => assert!(at <= start + CURRENT_FOR, "{:?}", at - start),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_delay_in_the_retry_after_header_counts() {
        let header = error_answer(
            429,
            Some(b"7"),
            br#"{"errcode":"M_UNKNOWN","error":"Slow"}"#,
        );
        assert!(matches!(
            outcome_of_error(header),
            Outcome::Limited(d) if d == Duration::from_secs(7)
        ));
        let body = error_answer(
            429,
            None,
            br#"{"errcode":"M_LIMIT_EXCEEDED","retry_after_ms":4000}"#,
        );
        assert!(matches!(
            outcome_of_error(body),
            Outcome::Limited(d) if d == Duration::from_secs(4)
        ));
        // The header goes before the body, as the spec has it.
        let both = error_answer(
            429,
            Some(b"9"),
            br#"{"errcode":"M_LIMIT_EXCEEDED","retry_after_ms":4000}"#,
        );
        assert!(matches!(
            outcome_of_error(both),
            Outcome::Limited(d) if d == Duration::from_secs(9)
        ));
        let plain = error_answer(429, Some(b"12"), b"<html>Too many</html>");
        assert!(matches!(
            outcome_of_error(plain),
            Outcome::Limited(d) if d == Duration::from_secs(12)
        ));
        let refused = error_answer(
            403,
            None,
            br#"{"errcode":"M_FORBIDDEN","error":"Presence is disabled on this server"}"#,
        );
        assert!(matches!(outcome_of_error(refused), Outcome::Disabled));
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
