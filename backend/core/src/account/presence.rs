//! Presence: the `presence` and `ownPresence` streams.
//!
//! Presence does not come with simplified sliding sync, so the backend asks
//! the homeserver about one user at a time (`GET /presence/{userId}/status`).
//! It asks only while a UI shows presence: the subscriptions of the
//! `presence` stream are the demand, and without one nothing is sent. Every
//! UI of the account shares one schedule:
//!
//! - **Filling**: users never asked about yet are asked about first, the
//!   users shown first, then the members of the open lists, recent senders
//!   first and then by power, at most [`FILL`] a second.
//! - **Asked about again**: everyone answered for before is asked about
//!   again at most [`RECHECK`] times a minute for the account in all, one
//!   every ten seconds at the most (the pace decided on 2026-12-02: a
//!   homeserver sees no more of Dirac than of a person). The six go first
//!   to the person of an open profile or direct message (due every
//!   [`DUE_PROFILE`], or [`DUE_GONE`] once they went), then to someone
//!   active lately. At most [`ROUTINE`] of them go to the rows in view
//!   (every [`DUE_SHOWN`] for someone there, less often for someone offline
//!   or unknown), then to the other members of an open list who are online,
//!   idle or active lately, and last to the silent ones. Everyone whose answers stay the same is due ever less
//!   often, up to [`MOST_PROFILE`], [`MOST_SHOWN`] and [`MOST_LISTED`].
//! - **Activity first**: a member who sends a message, a receipt or a typing
//!   notice in an open list's room, unless they are online already, and a
//!   user whose profile opens, goes ahead of the others of their kind once
//!   their answer is older than [`NUDGE_AFTER`]; a message, typing notice or
//!   receipt shows them online at once without a check ([`ACTIVE_FOR`]).
//! - **Little while nobody is there**: without input for [`IN_FRONT_FOR`],
//!   as in a window behind another, no answer is asked for again for being
//!   old, and nobody out of view for the first time; the next input goes on
//!   with both. Back from such a time, or from one with no list shown, the
//!   rows in view whose answers are older than [`MOST_SHOWN`] go ahead of
//!   the other old answers once, held to [`RECHECK`] alone.
//! - **Nothing while hidden**: the web client closes its presence streams
//!   while its page is hidden, and with no stream open nothing is asked.
//!
//! Checks of every kind together never exceed [`FILL`] a second; the
//! account's own few requests keep to [`OWN`] beside them.
//!
//! A homeserver that limits the checks (429) pauses the schedule for as long
//! as it says, and the account's own reads with it; failures back off, each
//! of the two by itself, but a check answered after one that failed ends the
//! pause of the account's own. A request that fails never turns a known
//! state into a guess: the last answer stays, marked `stale`.
//!
//! The account's own presence follows the user, as Discord's does: online
//! while the user is at Dirac (input in a window that shows the account,
//! `presence.inUse`, within the host's idle time, ten minutes), idle
//! (`unavailable`) while Dirac runs and the account syncs but nobody is at
//! it: a window hidden, minimized or closed to the tray, a server with no tab
//! open, an account signed in beside the one in view. Dirac never tells
//! "offline" on its way out: once the sync stops (the app quit, the account
//! signed out, the server stopped, or Android pausing it in the
//! background), nothing more is told, and the homeserver's own timeout takes
//! the account offline, as it did for 1.9.
//!
//! Dirac 1.9's classic `/sync` never touched the user's status message, and
//! neither does Dirac where the homeserver allows it:
//!
//! - Tuwunel takes the presence from simplified sliding sync's parameter,
//!   keeping the status message, as it did from the classic `/sync`: the
//!   account's sync says online or idle while the account syncs, and a
//!   change is sent at once (the SDK sends the request under way again).
//!   Nothing else is told. Tuwunel names itself at `/_tuwunel/server_version`.
//! - Continuwuity takes the account online from an empty read marker in one
//!   of its rooms, keeping the status message.
//! - Synapse lets a device go half a minute after it last heard from it. The
//!   account is read and changed (`PUT /presence/{userId}/status`) with the
//!   status message just read; online, empty read markers hold it from there
//!   ([`OWN_BEAT`]), which leave the status message alone and are not
//!   limited, with a read now and then whether they do. A marker would end
//!   idle, so idle is read and changed at every beat. The API has no
//!   conditional change, so a status message set elsewhere between the read
//!   and the change would be put back.
//! - Idle, a read marker would take the account online again. Continuwuity
//!   keeps a change for half an hour: idle is read and changed every
//!   [`IDLE_TOLD_KEPT`], with the status message read, unless the account
//!   is online: it turns idle by itself, or another device is in use.
//!
//! No classic `/sync` is ever sent for this: one without `since` is an
//! initial sync, for which a homeserver goes through every room of the
//! account, whatever its filter then leaves out.
//!
//! Dirac stands back from a state the spec does not name, such as busy,
//! until a read finds another. An `unavailable` is what a client nobody is
//! at says, another Dirac of the account's among them: it never holds back
//! the one that is in use.
//!
//! What is shown is the homeserver's last answer, with three exceptions,
//! since an `offline` that is wrong puts someone who is there among those
//! who are gone:
//!
//! - **The account's own row** is what this Dirac knows ([`Own::row`]):
//!   online while its user is at it, idle otherwise, never offline.
//! - **Someone who just did something** (a message, a typing notice, a
//!   receipt, [`activity_task`]) is online for [`ACTIVE_FOR`] where the
//!   homeserver takes them for gone or says nothing of them.
//! - **A bare `offline`** ([`Known::says_nothing`]) is unknown.
//!
//! A homeserver that keeps no presence is found out by telling it the
//! account's state and reading it back; from then on nothing is asked but,
//! every [`OFF_LOOK_AGAIN`], whether that changed.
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
    rooms::{Member, Membership},
};
use futures_util::{FutureExt, future::Either};
use matrix_sdk::{
    Client, Room,
    executor::spawn,
    ruma::{
        OwnedUserId, UserId, api::client::presence::get_presence,
        presence::PresenceState as SdkPresence, time::Instant,
    },
    sleep::sleep,
    sync::RoomUpdate,
};
use tokio::sync::{Notify, broadcast};

use matrix_sdk_ui::sync_service::State as SyncState;

use super::{Active, room::MembersFor, stall::Reach};
use crate::conn::Emitter;

/// How many checks may be sent in a second, of every kind: users never
/// asked about, and users asked about again. One: five a
/// second as a list opened came in bursts that homeservers which limit the
/// rate refused (2026-12-20); twenty rows in view still fill in as many
/// seconds.
pub(crate) const FILL: Pace = Pace {
    max: 1,
    per: Duration::from_secs(1),
    gap: Duration::from_secs(1),
};
/// The same for the members of an open list who are out of view: what they
/// are asked for is the list's order, which nobody waits for.
const FILL_LISTED: Pace = Pace {
    max: 1,
    per: Duration::from_secs(3),
    gap: Duration::from_secs(3),
};
/// How long rows must have been in view before those never asked about are:
/// a room passed on the way to another, or a list being scrolled, costs
/// nothing.
const SHOWN_SETTLES: Duration = Duration::from_secs(2);
/// The same for the members of an open list who are out of view.
const LIST_SETTLES: Duration = Duration::from_secs(10);
/// How many of the account's own requests (its reads, the beats that keep it
/// online) may be sent in a second: they are few, and never wait behind the
/// list of a large room as it fills in.
const OWN: Pace = Pace {
    max: 5,
    per: Duration::from_secs(1),
    gap: Duration::from_millis(200),
};
/// How many times a minute users asked about before may be asked about
/// again, of every kind together: the person of a profile or a direct
/// message, the rows in view, those active lately and the other members of
/// an open list. Evenly spread, so that a profile just opened waits at most
/// one gap.
pub(crate) const RECHECK: Pace = Pace {
    max: 6,
    per: Duration::from_secs(60),
    gap: Duration::from_secs(10),
};
/// The same for those of them asked about only because their answer grew old:
/// the rows in view and the other members of an open list. What someone does
/// shows at once without it, so this is for those who come and go silently.
pub(crate) const ROUTINE: Pace = Pace {
    max: 1,
    per: Duration::from_secs(60),
    gap: Duration::from_secs(60),
};
/// How long after the last input told of (a window tells at most once a
/// minute) the user still counts as in front of Dirac. Afterwards nobody is
/// asked about again for an old answer, nor anyone out of view, until input
/// comes.
const IN_FRONT_FOR: Duration = Duration::from_secs(150);
/// Checks under way at once.
const IN_FLIGHT: usize = 4;
/// How long one check may take.
const CHECK_TIMEOUT: Duration = Duration::from_secs(20);
/// Each `DUE_*` below doubles with every answer that says the same as the
/// one before, up to these: someone online all day, or gone for weeks, is
/// asked about ever less, and someone who came or went lately soon again.
const MOST_PROFILE: Duration = Duration::from_secs(5 * 60);
const MOST_SHOWN: Duration = Duration::from_secs(15 * 60);
const MOST_LISTED: Duration = Duration::from_secs(60 * 60);
/// How long after its last answer the person of a profile or a direct
/// message (a look at no more than [`PROFILE_USERS`]) is due again, also one
/// nothing is known of: someone Continuwuity never had presence of may come
/// online at any moment.
const DUE_PROFILE: Duration = Duration::from_secs(30);
/// The same for one of them the homeserver had there and then took for gone:
/// twice, and doubling from there. Nothing but another look tells that they
/// are back, which most who dropped out for a moment soon are (their
/// computer slept, their connection changed).
const DUE_GONE: Duration = Duration::from_secs(20);
/// The same for a row in view: online or idle, offline, unknown.
const DUE_SHOWN: Duration = Duration::from_secs(3 * 60);
const DUE_SHOWN_OFFLINE: Duration = Duration::from_secs(5 * 60);
const DUE_SHOWN_UNKNOWN: Duration = Duration::from_secs(10 * 60);
/// The same for a member of an open list who is not shown.
const DUE_LISTED_ACTIVE: Duration = Duration::from_secs(15 * 60);
const DUE_LISTED_OFFLINE: Duration = Duration::from_secs(30 * 60);
/// A member out of view the homeserver would not tell about (a 404 for
/// someone who never had presence) is asked about again this rarely.
const DUE_LISTED_UNKNOWN: Duration = Duration::from_secs(30 * 60);
/// Activity puts a member the homeserver has idle first in line once their
/// answer is this old, twice that after a check for it changed nothing, and
/// so on up to [`ACTIVE_FOR`]. Nobody else is asked about for it: whoever
/// does something shows online by that alone ([`LAPSE_LOOK`]).
pub(crate) const NUDGE_AFTER: Duration = Duration::from_secs(10);
/// How long someone counts as there after a message, a typing notice or a
/// receipt of theirs, where the homeserver says nothing of them or takes
/// them for gone.
const ACTIVE_FOR: Duration = Duration::from_secs(5 * 60);
/// How long before [`ACTIVE_FOR`] is over someone in an open list is asked
/// about, so that what shows then is current. Not before: until then they
/// show online, whatever the homeserver answers.
const LAPSE_LOOK: Duration = Duration::from_secs(20);
/// Checks that go unanswered this long, failing or waiting out a limit,
/// leave every answer `stale`: nothing shows as current that could not be
/// asked again.
const OUTAGE: Duration = Duration::from_secs(2 * 60);
/// A user asked about this lately is kept past [`KEPT`].
const ASKED_LATELY: Duration = Duration::from_secs(60);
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

/// How often the account is told online or idle on Synapse
/// ([`Teller::Change`]), which lets a device go [`DEVICE_KEPT`] after it last
/// heard from it.
pub(crate) const OWN_BEAT: Duration = Duration::from_secs(27);
/// How long Synapse keeps a device it does not hear from.
const DEVICE_KEPT: Duration = Duration::from_secs(30);
/// Read markers hold the account at Synapse only while each beat is answered
/// within this: any slower, and the next could come after [`DEVICE_KEPT`].
const BEAT_TAKES: Duration = Duration::from_secs(2);
/// How long a read that finds the account online at Synapse is relied on
/// while read markers hold it: with every second marker it is read again, as
/// a marker does nothing for a device Synapse let go (it started again, or
/// the computer slept).
const OWN_READ_KEPT: Duration = Duration::from_secs(50);
/// How often the account's presence is read, and a read marker sent, on
/// Continuwuity, which writes nothing for a marker within a minute of the
/// last, makes the account idle 5 minutes after the last (measured
/// 2026-12-21: 300 s) and offline half an hour after that.
const MARKER_BEAT: Duration = Duration::from_secs(270);
/// How soon an account Continuwuity still has online is read again while
/// nobody is at this Dirac. It keeps one state for all of an account's
/// devices, so where the account has others, idle is never told over an
/// online one, which may be another device's in use; this Dirac's own ends
/// five minutes after its last read marker.
const ONLINE_LOOK_AGAIN: Duration = Duration::from_secs(5 * 60 + 15);
/// How often idle is told again on Continuwuity, which keeps a change for
/// half an hour.
const IDLE_TOLD_KEPT: Duration = Duration::from_secs(25 * 60);
/// How soon after a read that told nothing it is tried again.
const IDLE_RETRY: Duration = Duration::from_secs(5);
/// How often the account's presence is read while a state set by hand holds.
const OWN_READ_UNSURE: Duration = Duration::from_secs(30);
/// How often, and how far apart, the account is read after a change until
/// its bare `offline` means a homeserver that keeps no presence: a busy one
/// may take a moment to catch up.
const OFF_READS: usize = 3;
const OFF_READ_AFTER: Duration = Duration::from_secs(2);
/// A homeserver found to keep no presence is looked at again after this.
const OFF_LOOK_AGAIN: Duration = Duration::from_secs(10 * 60);
/// What Dirac tells of the account being refused, unanswered or without
/// effect this long is said ([`OwnPresence::untold`]).
const UNTOLD_AFTER: Duration = Duration::from_secs(2 * 60);
/// A read older than this when its answer is in hand is not followed by a
/// change: the change carries the status message the read found.
const FRESH_READ: Duration = Duration::from_secs(1);
/// Finding out the homeserver's [`Teller`] is asked again after this,
/// doubling up to [`MOST_BACKOFF`], when it was not answered plainly.
const LEARN_AGAIN: Duration = Duration::from_secs(30);
/// How soon it is looked again whether the homeserver answers the syncs:
/// while it does not, nobody is asked about. [`own_task`] tells of the change
/// as it comes, so that nothing has to look all the time meanwhile.
const TROUBLE_LOOK: Duration = Duration::from_secs(60);
/// How long one of the account's own requests may take. Long enough for a
/// slow homeserver: one cut off sooner was followed by the next at once, so
/// that a homeserver taking 15 to 30 seconds to answer got them back to back.
/// Only one is ever under way.
const OWN_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a change of the sync, of input or of the windows waits before
/// it is looked at, so that changes in a burst are looked at once.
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
    /// The homeserver leaves `currently_active` out for someone offline, as
    /// Synapse does: their `last_active_ts` is then what they did, not when
    /// `offline` was told.
    last_active_is_theirs: bool,
}

impl Known {
    /// A bare `offline`, which is how Synapse and Tuwunel answer for
    /// someone they never had presence of (and Synapse for everyone with
    /// presence off): it says nothing, least of all that they are gone.
    fn says_nothing(&self) -> bool {
        self.presence == PresenceState::Offline
            && self.last_active_ts.is_none()
            && self.status_msg.is_none()
    }

    /// Whether someone who was offline did something since: Synapse goes on
    /// answering `offline` for a device it let go, also when it hears from
    /// it again, and only moves the time they were last active.
    fn active_since(&self, before: &Known) -> Option<u64> {
        let offline = |k: &Known| k.presence == PresenceState::Offline && k.last_active_is_theirs;
        let at = self.last_active_ts?;
        // The time is worked out from how long ago it was: a little apart
        // from one answer to the next.
        (offline(self) && offline(before) && before.last_active_ts? + 3_000 < at).then_some(at)
    }
}

#[derive(Default)]
struct Entry {
    known: Option<Known>,
    /// When the homeserver last had them online or idle itself, in
    /// milliseconds since the epoch.
    there_ts: Option<u64>,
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
    /// How many answers in a row said the same as the one before.
    same: u32,
    /// How many checks in a row for something the user did changed nothing.
    vain: u32,
    /// Asked about ahead of everyone else: the user was active in an open
    /// list's room, or their profile opened.
    nudged: bool,
    /// Their profile or direct message just opened, with an answer older
    /// than [`NUDGE_AFTER`]: asked about at once, out of the allowance of
    /// first looks ([`FILL`]) rather than [`RECHECK`]'s.
    opened: bool,
}

impl Entry {
    /// How long after an answer the user is due again, if ever, as a UI
    /// looks at them; `lately` when they did something in the last
    /// [`ACTIVE_FOR`], which counts as being there.
    fn interval(&self, look: Look, lately: bool) -> Option<Duration> {
        let state = self.known.as_ref().map(|k| k.presence);
        let there = lately
            || matches!(
                state,
                Some(PresenceState::Online | PresenceState::Unavailable)
            );
        let offline = state == Some(PresenceState::Offline);
        if look == Look::Profile && offline && self.there_ts.is_some() {
            let again = self.same.saturating_sub(1);
            return Some(doubled(DUE_GONE, again, MOST_PROFILE));
        }
        let first = match look {
            Look::Profile => DUE_PROFILE,
            Look::Shown if there => DUE_SHOWN,
            Look::Shown if offline => DUE_SHOWN_OFFLINE,
            Look::Shown => DUE_SHOWN_UNKNOWN,
            Look::Listed if state.is_none() => return None,
            Look::Listed if there => DUE_LISTED_ACTIVE,
            Look::Listed if offline => DUE_LISTED_OFFLINE,
            Look::Listed => DUE_LISTED_UNKNOWN,
        };
        let most = match look {
            Look::Profile => MOST_PROFILE,
            Look::Shown => MOST_SHOWN,
            Look::Listed => MOST_LISTED,
        };
        Some(doubled(first, self.same, most))
    }

    /// Puts the user first in line for something they did, unless that says
    /// no more than what is known, or they were answered for lately.
    fn did_something(&mut self, now: Instant) {
        let idle = self
            .known
            .as_ref()
            .is_some_and(|k| k.presence == PresenceState::Unavailable);
        if !idle {
            return;
        }
        let after = doubled(NUDGE_AFTER, self.vain, ACTIVE_FOR);
        if self
            .answered
            .is_none_or(|answered| now.saturating_duration_since(answered) >= after)
        {
            self.nudged = true;
        }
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

/// How a UI looks at a user, the closest first: what comes first in line
/// when more are due than [`RECHECK`] allows.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Look {
    /// The person of a profile or a direct message: a look at no more than
    /// [`PROFILE_USERS`].
    Profile,
    /// A row in view.
    Shown,
    /// A member of an open list who is not shown.
    Listed,
}

/// What one subscription wants.
struct Demand {
    shown: Vec<OwnedUserId>,
    roster: Vec<OwnedUserId>,
    /// Since when.
    since: Instant,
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
    /// Those of them about members out of view, also held to
    /// [`FILL_LISTED`].
    fill_listed: Window,
    /// The account's own requests, held to [`OWN`].
    own_sent: Window,
    /// Checks of users asked about before, of every kind, also held to
    /// [`RECHECK`].
    recheck: Window,
    /// Those of them made for an old answer alone, also held to [`ROUTINE`].
    routine: Window,
    /// Since when nobody is there to see an answer: no list is open, the
    /// app is in the background, or the user is not in front of it.
    absent_since: Option<Instant>,
    /// When the last absence of at least [`IN_FRONT_FOR`] ended.
    returned: Option<Instant>,
    /// Nobody is asked about before this: the homeserver limited us, or
    /// failed.
    paused_until: Option<Instant>,
    /// The same for a limit alone, which the account's own requests keep to:
    /// a check that failed says nothing of them.
    limited_until: Option<Instant>,
    failures: u32,
    /// Since when checks have failed or waited out a limit, with no answer
    /// in between.
    unanswered_since: Option<Instant>,
    /// Every answer was made stale for an [`OUTAGE`] that is not over yet.
    outage: bool,
    /// What the streams are to show of answers changed outside a check:
    /// made stale, or cleared.
    pending: Vec<UserPresence>,
    /// The homeserver keeps no presence: nobody else is asked about.
    disabled: bool,
    uses: u64,
    /// Until when someone counts as there ([`ACTIVE_FOR`]), and since when
    /// that is known, for those seen doing something since the homeserver
    /// last had them there itself.
    active: HashMap<OwnedUserId, (Instant, Instant)>,
    /// The time of the latest thing each did that counted, in the last
    /// [`ACTIVE_FOR`]: one that comes again counts for nothing.
    did: HashMap<OwnedUserId, u64>,
    /// The account itself, as this Dirac has it ([`Own::row`]): its own row
    /// never waits for, nor follows, an answer that takes it for gone.
    own: Option<(OwnedUserId, PresenceState)>,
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
    /// A user never asked about.
    Fill,
    /// The same, a member of an open list who is out of view.
    FillListed,
    /// The person of a profile, or someone who just did something, asked
    /// about again.
    Recheck,
    /// A row in view asked about again, its answer being old.
    Shown,
    /// The same once after an absence, during which it grew older than
    /// [`MOST_SHOWN`].
    Returned,
    /// The person of a profile or direct message just opened, asked about
    /// again at once: a look the user asked for, counted with first looks.
    Opened,
    /// A member of an open list, not shown, asked about again.
    Listed,
}

impl Schedule {
    /// Everyone wanted, how a UI looks at them, and since when.
    fn wanted(&self) -> impl Iterator<Item = (&OwnedUserId, Look, Instant)> {
        // The closest look first, and the latest subscription first: a
        // profile just opened goes before the list behind it.
        let profile = |d: &Demand| d.shown.len() <= PROFILE_USERS;
        let profiles = self
            .demands
            .iter()
            .rev()
            .filter(move |(_, d)| profile(d))
            .flat_map(|(_, d)| d.shown.iter().map(|u| (u, Look::Profile, d.since)));
        let shown = self
            .demands
            .iter()
            .rev()
            .filter(move |(_, d)| !profile(d))
            .flat_map(|(_, d)| d.shown.iter().map(|u| (u, Look::Shown, d.since)));
        let roster = self
            .demands
            .iter()
            .rev()
            .flat_map(|(_, d)| d.roster.iter().map(|u| (u, Look::Listed, d.since)));
        profiles.chain(shown).chain(roster)
    }

    /// Notes when an absence begins and ends.
    fn note_absence(&mut self, now: Instant, own: OwnView) {
        if own.background || own.away || self.demands.is_empty() {
            // Away begins only that long after the last input.
            let passed = if own.away {
                IN_FRONT_FOR
            } else {
                Duration::ZERO
            };
            let since = now.checked_sub(passed).unwrap_or(now);
            self.absent_since.get_or_insert(since);
        } else if let Some(since) = self.absent_since.take()
            && now.saturating_duration_since(since) >= IN_FRONT_FOR
        {
            self.returned = Some(now);
        }
    }

    fn next(&mut self, now: Instant, own: OwnView) -> Next {
        self.note_absence(now, own);
        if self.disabled || own.background || self.demands.is_empty() {
            return Next::Idle;
        }
        if own.hold {
            return Next::Until(now + Duration::from_millis(250));
        }
        let outage_at = self
            .unanswered_since
            .filter(|_| !self.outage)
            .map(|since| since + OUTAGE);
        if outage_at.is_some_and(|at| at <= now) {
            self.expire(now);
        }
        if own.trouble {
            return Next::Until(now + TROUBLE_LOOK);
        }
        if let Some(until) = self.paused_until {
            if until > now {
                let wake = outage_at
                    .filter(|at| *at > now)
                    .map_or(until, |at| at.min(until));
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

        // Users never answered for are filled in, the nudged and the shown
        // first. Users answered for are asked about again, all of them at
        // one pace ([`RECHECK`]): the person of a profile or a direct
        // message first, then the rows in view that grew old during an
        // absence, those active lately, the other rows in view, the
        // other members there or lately active and last the silent ones;
        // within each, the most overdue for how often they are due first,
        // so that when more are due than the pace allows, everyone of a kind
        // waits the same multiple of their interval.
        type Rank = (u8, std::cmp::Reverse<u128>);
        let mut fill: Option<(bool, Look, &OwnedUserId)> = None;
        let mut pick: Option<(Rank, &OwnedUserId, bool)> = None;
        let mut opened: Option<&OwnedUserId> = None;
        let mut later: Option<Instant> = None;
        let mut seen = HashSet::new();
        let returned = self.returned.filter(|at| now < *at + MOST_SHOWN);
        for (user, look, since) in self.wanted() {
            if !seen.insert(user) || self.in_flight.contains(user) {
                continue;
            }
            let entry = self.entries.get(user);
            if let Some(retry) = entry.and_then(|e| e.retry).filter(|at| *at > now) {
                later = Some(later.map_or(retry, |l| l.min(retry)));
                continue;
            }
            let mut nudged = entry.is_some_and(|e| e.nudged);
            if look == Look::Profile && entry.is_some_and(|e| e.opened && e.attempted.is_some()) {
                // Opened just now: at once, before everything else.
                opened = opened.or(Some(user));
                continue;
            }
            let active_until = self.active.get(user).map(|(until, _)| *until);
            let active_until = active_until.filter(|until| *until > now);
            let lately = active_until.is_some();
            if let Some(until) = active_until
                && look != Look::Profile
                && !nudged
            {
                // They show online for now, whatever is answered.
                // In a browser the clock starts with the worker, and a time
                // before that cannot be told: `None`, which is over.
                let look_at = until.checked_sub(LAPSE_LOOK);
                if let Some(look_at) = look_at.filter(|at| now < *at) {
                    later = Some(later.map_or(look_at, |l| l.min(look_at)));
                    continue;
                }
                let looked = entry
                    .and_then(|e| e.attempted)
                    .is_some_and(|at| look_at.is_none_or(|look_at| at >= look_at));
                if looked || own.away && look == Look::Listed {
                    later = Some(later.map_or(until, |l| l.min(until)));
                    continue;
                }
                nudged = true;
            }
            let known = entry.is_some_and(|e| e.answered.is_some());
            // Not asked about since the user is back: once each.
            let grew_old = look == Look::Shown
                && returned.is_some_and(|back| {
                    entry.is_some_and(|e| {
                        e.answered.is_some_and(|at| at + MOST_SHOWN <= back)
                            && e.attempted.is_some_and(|at| at < back)
                    })
                });
            let mut offer = |overdue: u128, there: bool| {
                let class = match look {
                    Look::Profile => 0,
                    _ if grew_old => 1,
                    _ if nudged => 2,
                    Look::Shown => 3,
                    Look::Listed if there => 4,
                    Look::Listed => 5,
                };
                let rank = (class, std::cmp::Reverse(overdue));
                if pick.is_none_or(|(best, _, _)| rank < best) {
                    pick = Some((rank, user, known));
                }
            };
            let there = |entry: &Entry| {
                lately
                    || entry.known.as_ref().is_some_and(|k| {
                        matches!(
                            k.presence,
                            PresenceState::Online | PresenceState::Unavailable
                        )
                    })
            };
            match entry.filter(|e| e.attempted.is_some()) {
                None if own.away && look == Look::Listed && !nudged => {}
                None => {
                    let settles = match look {
                        _ if nudged => Duration::ZERO,
                        Look::Profile => Duration::ZERO,
                        Look::Shown => SHOWN_SETTLES,
                        Look::Listed => LIST_SETTLES,
                    };
                    if since + settles > now {
                        let at = since + settles;
                        later = Some(later.map_or(at, |l| l.min(at)));
                        continue;
                    }
                    // The shown come first in `wanted`; a nudged member
                    // goes before them.
                    if fill.is_none_or(|(first, _, _)| nudged && !first) {
                        fill = Some((nudged, look, user));
                    }
                }
                // Asked about before and never answered (the look failed):
                // a repeat, due once its retry allows.
                Some(entry) if entry.answered.is_none() => {
                    let since = now
                        .saturating_duration_since(entry.attempted.expect("attempted"))
                        .as_millis();
                    let interval = entry.interval(look, lately).unwrap_or(DUE_LISTED_OFFLINE);
                    let overdue = since * 1000 / interval.as_millis().max(1);
                    offer(if nudged { u128::MAX } else { overdue }, there(entry));
                }
                Some(entry) => {
                    let answered = entry.answered.expect("answered");
                    let Some(interval) = entry.interval(look, lately) else {
                        if nudged {
                            // Not due by itself, but active lately.
                            offer(u128::MAX, true);
                        }
                        continue;
                    };
                    if own.away && !nudged {
                        // Input wakes the schedule.
                        continue;
                    }
                    let due = answered + interval;
                    if !nudged && due > now {
                        later = Some(later.map_or(due, |l| l.min(due)));
                        continue;
                    }
                    let overdue = if nudged {
                        u128::MAX
                    } else {
                        now.saturating_duration_since(answered).as_millis() * 1000
                            / interval.as_millis().max(1)
                    };
                    offer(overdue, there(entry));
                }
            }
        }

        // In this order, each as soon as its pace allows: the person of a
        // profile or a direct message just opened, at the pace of first
        // looks, then asked about again, the nudged and the
        // shown never asked about, everyone else asked about again, and the
        // other members never asked about, so that a long first sweep of a
        // large room neither holds the rows in view nor is held by them for
        // good.
        let opened = opened.cloned();
        let fill = fill.map(|(nudged, look, user)| {
            let first = nudged || look != Look::Listed;
            let kind = if first { Kind::Fill } else { Kind::FillListed };
            (first, user.clone(), kind)
        });
        let pick = pick.map(|((class, _), user, known)| {
            let kind = match class {
                // Nothing is known of them yet: not an old answer.
                _ if !known => Kind::Recheck,
                0 | 2 => Kind::Recheck,
                1 => Kind::Returned,
                3 => Kind::Shown,
                _ => Kind::Listed,
            };
            (class == 0, user.clone(), kind)
        });
        let all_free = self.fill.free_at(FILL, now);
        let listed_free = self.fill_listed.free_at(FILL_LISTED, now).max(all_free);
        let recheck_free = self.recheck.free_at(RECHECK, now).max(all_free);
        let routine_free = self.routine.free_at(ROUTINE, now).max(recheck_free);
        let again_free = |kind: Kind| match kind {
            Kind::Shown | Kind::Listed => routine_free,
            _ => recheck_free,
        };
        let mut wait = later;
        let mut consider = |free: Instant| {
            wait = Some(wait.map_or(free, |w| w.min(free)));
            free <= now
        };
        let order = [
            opened.map(|user| (user, Kind::Opened, all_free)),
            pick.clone()
                .filter(|(profile, _, _)| *profile)
                .map(|(_, user, kind)| (user, kind, again_free(kind))),
            fill.clone()
                .filter(|(first, _, _)| *first)
                .map(|(_, user, kind)| (user, kind, all_free)),
            pick.map(|(_, user, kind)| (user, kind, again_free(kind))),
            fill.filter(|(first, _, _)| !*first)
                .map(|(_, user, kind)| (user, kind, listed_free)),
        ];
        for (user, kind, free) in order.into_iter().flatten() {
            if consider(free) {
                return Next::Check(user, kind);
            }
        }
        wait.map_or(Next::Idle, Next::Until)
    }

    fn sent(&mut self, user: &UserId, kind: Kind, now: Instant) {
        self.entries.entry(user.to_owned()).or_default().attempted = Some(now);
        self.in_flight.insert(user.to_owned());
        self.fill.record(now);
        match kind {
            Kind::Fill | Kind::Opened => {}
            Kind::FillListed => self.fill_listed.record(now),
            Kind::Recheck | Kind::Returned => self.recheck.record(now),
            Kind::Shown | Kind::Listed => {
                self.recheck.record(now);
                self.routine.record(now);
            }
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
            self.disable(now);
            return None;
        }
        let entry = self.entries.entry(user.to_owned()).or_default();
        let before = entry.known.clone().map(|k| (k, entry.stale));
        // A 404 means nothing is known, unless the user had presence: then
        // it is likely Tuwunel's for a check that crossed their own change,
        // and they are asked again soon, still shown as they were.
        let was = entry.known.clone();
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
                let same = was.as_ref().is_some_and(|was| {
                    was.presence == known.presence
                        && was.status_msg == known.status_msg
                        && known.active_since(was).is_none()
                });
                entry.same = if same {
                    entry.same.saturating_add(1)
                } else {
                    0
                };
                entry.vain = match (same, entry.nudged && !entry.opened) {
                    (false, _) => 0,
                    (true, true) => entry.vain.saturating_add(1),
                    (true, false) => entry.vain,
                };
                entry.known = Some(known);
                entry.answered = Some(now);
                entry.nudged = false;
                entry.opened = false;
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
                self.limited_until = Some(extend(self.limited_until, now + pause));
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
        let now_known = entry.known.clone();
        let there = |k: &Known| {
            matches!(
                k.presence,
                PresenceState::Online | PresenceState::Unavailable
            )
        };
        let asked = entry.attempted;
        if now_known.as_ref().is_some_and(there) {
            entry.there_ts = Some(now_ms());
            // The homeserver has them there itself: when it takes them for
            // gone later, they went.
            self.active.remove(user);
        } else if was.as_ref().is_some_and(there)
            && now_known
                .as_ref()
                .is_some_and(|k| k.presence == PresenceState::Offline)
            && self
                .active
                .get(user)
                .is_some_and(|(_, since)| asked.is_some_and(|asked| asked >= *since))
        {
            // It had them there and, asked after what they did, says that
            // they went.
            self.active.remove(user);
        }
        if let (Some(was), Some(known)) = (&was, &now_known)
            && let Some(at) = known.active_since(was)
        {
            self.count_active(user, at, now);
        }
        let entry = &self.entries[user];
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
        changed.then(|| self.shown(user, now)).flatten()
    }

    /// What a UI shows of `user`: what the homeserver last said, but of the
    /// account itself what this Dirac knows, and of someone who just did
    /// something that they are there, whatever the homeserver makes of them.
    /// Nothing while there is nothing to say.
    fn shown(&self, user: &UserId, now: Instant) -> Option<UserPresence> {
        let entry = self.entries.get(user);
        let known = entry.and_then(|entry| entry.known.as_ref());
        let said = known.map(|known| {
            if known.says_nothing() {
                PresenceState::Unknown
            } else {
                known.presence
            }
        });
        let own = self.own.as_ref().filter(|(own, _)| own == user);
        let presence = match (own, said) {
            // Another client of the account may be in use.
            (Some((_, PresenceState::Unavailable)), Some(PresenceState::Online)) => {
                PresenceState::Online
            }
            (Some((_, state)), _) => *state,
            (None, None | Some(PresenceState::Offline | PresenceState::Unknown))
                if self.active.get(user).is_some_and(|(until, _)| *until > now) =>
            {
                PresenceState::Online
            }
            (None, said) => said?,
        };
        Some(UserPresence {
            user_id: user.to_string(),
            presence,
            status_msg: known.and_then(|known| known.status_msg.clone()),
            currently_active: known.is_some_and(|known| known.currently_active),
            last_active_ts: known.and_then(|known| known.last_active_ts),
            checked_ts: known.map_or_else(now_ms, |known| known.checked_ts),
            stale: entry.is_some_and(|entry| entry.stale),
        })
    }

    /// Counts `user` as there for [`ACTIVE_FOR`] from `at`, in milliseconds
    /// since the epoch. A time still to come is a clock that is ahead: now.
    fn count_active(&mut self, user: &UserId, at: u64, now: Instant) {
        let ago = Duration::from_millis(now_ms().saturating_sub(at));
        let Some(left) = ACTIVE_FOR.checked_sub(ago).filter(|left| !left.is_zero()) else {
            return;
        };
        let (until, since) = self.active.entry(user.to_owned()).or_insert((now, now));
        *until = (*until).max(now + left);
        *since = now;
    }

    /// Someone did something, each at the time given: what that changes of
    /// what is shown. The same thing counts once, however often a sync or a
    /// list brings it, and one read back from a room's `history` only if the
    /// homeserver has not had them there since: who wrote, and then went,
    /// is gone.
    fn seen_active(
        &mut self,
        users: impl IntoIterator<Item = (OwnedUserId, u64)>,
        history: bool,
        now: Instant,
    ) -> Vec<UserPresence> {
        let oldest = now_ms().saturating_sub(ACTIVE_FOR.as_millis() as u64);
        self.did.retain(|_, at| *at >= oldest);
        let mut changed = Vec::new();
        for (user, at) in users {
            let there_ts = self.entries.get(&user).and_then(|entry| entry.there_ts);
            if at < oldest
                || self.did.get(&user).is_some_and(|did| *did >= at)
                || (history && there_ts.is_some_and(|there| there >= at))
            {
                continue;
            }
            self.did.insert(user.clone(), at);
            let before = self.shown(&user, now).map(|shown| shown.presence);
            self.count_active(&user, at, now);
            let after = self.shown(&user, now);
            if after.as_ref().map(|shown| shown.presence) != before {
                changed.extend(after);
            }
        }
        changed
    }

    /// Lets those go who did nothing more for [`ACTIVE_FOR`]: what is shown
    /// of them is the homeserver's answer again. Returns when the next is
    /// due.
    fn let_go(&mut self, now: Instant) -> Option<Instant> {
        let over: Vec<OwnedUserId> = self
            .active
            .iter()
            .filter(|(_, (until, _))| *until <= now)
            .map(|(user, _)| user.clone())
            .collect();
        for user in over {
            self.active.remove(&user);
            let shown = self.shown(&user, now).unwrap_or_else(|| UserPresence {
                user_id: user.to_string(),
                presence: PresenceState::Unknown,
                status_msg: None,
                currently_active: false,
                last_active_ts: None,
                checked_ts: now_ms(),
                stale: false,
            });
            self.pending.push(shown);
        }
        self.active.values().map(|(until, _)| *until).min()
    }

    /// Takes what this Dirac knows of the account itself, and returns its
    /// row if that changes it.
    fn set_own(
        &mut self,
        user: &UserId,
        state: PresenceState,
        now: Instant,
    ) -> Option<UserPresence> {
        let before = self.shown(user, now).map(|shown| shown.presence);
        self.own = Some((user.to_owned(), state));
        self.shown(user, now)
            .filter(|shown| Some(shown.presence) != before)
    }

    /// Pauses every presence request of the account until `until`, its own
    /// included, for as long as the homeserver asked: a pause under way that
    /// ends later stays as it is.
    fn pause_until(&mut self, until: Instant) {
        self.paused_until = Some(extend(self.paused_until, until));
        self.limited_until = Some(extend(self.limited_until, until));
    }

    /// The homeserver limited a request of the account's own: every
    /// presence request pauses, as for a limited check, and the time
    /// without answers counts toward an [`OUTAGE`].
    fn limited(&mut self, until: Instant, now: Instant) {
        self.pause_until(until);
        self.unanswered_since.get_or_insert(now);
    }

    /// When the limit under way ends, if one is.
    fn limited_at(&self, now: Instant) -> Option<Instant> {
        self.limited_until.filter(|until| *until > now)
    }

    /// The homeserver took a change of the account's own: what it answered
    /// before, of this Dirac, is over.
    fn told_own(&mut self, state: PresenceState, now: Instant) -> Option<UserPresence> {
        let (user, _) = self.own.clone()?;
        let before = self.shown(&user, now).map(|shown| shown.presence);
        self.entries.get_mut(&user)?.known.as_mut()?.presence = state;
        self.shown(&user, now)
            .filter(|shown| Some(shown.presence) != before)
    }

    /// The homeserver keeps no presence: nothing is asked again, and every
    /// answer shown is cleared, so that none from before stays.
    fn disable(&mut self, now: Instant) {
        self.disabled = true;
        let mut cleared = Vec::new();
        for (user, entry) in &mut self.entries {
            if entry
                .known
                .as_ref()
                .is_some_and(|k| k.presence != PresenceState::Unknown)
            {
                entry.known = Some(nothing_known());
                entry.stale = false;
                cleared.push(user.clone());
            }
        }
        for user in cleared {
            let shown = self.shown(&user, now);
            self.pending.extend(shown);
        }
    }

    /// Marks every answer stale: checks went unanswered for an [`OUTAGE`].
    fn expire(&mut self, now: Instant) {
        self.outage = true;
        let mut expired = Vec::new();
        for (user, entry) in &mut self.entries {
            if entry.known.is_some() && !entry.stale {
                entry.stale = true;
                expired.push(user.clone());
            }
        }
        for user in expired {
            let shown = self.shown(&user, now);
            self.pending.extend(shown);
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
                entry.opened = entry.nudged;
            }
        }
        self.demands.push((
            id,
            Demand {
                shown,
                roster,
                since: now,
            },
        ));
        id
    }

    /// These users did something ([`Entry::did_something`]); whether any of
    /// them is now first in line.
    fn nudge(&mut self, users: impl IntoIterator<Item = OwnedUserId>, now: Instant) -> bool {
        let mut any = false;
        for user in users {
            let entry = self.entries.entry(user).or_default();
            entry.did_something(now);
            any |= entry.nudged;
        }
        any
    }

    /// Drops the answers about users nobody wants once there are too many.
    fn trim(&mut self, now: Instant) {
        if self.entries.len() <= KEPT {
            return;
        }
        let wanted: HashSet<OwnedUserId> = self.wanted().map(|(u, _, _)| u.clone()).collect();
        let mut unwanted: Vec<(u64, OwnedUserId)> = self
            .entries
            .iter()
            // A user asked about within the minute stays, so that asking
            // again is counted as a repeat.
            .filter(|(u, e)| {
                !wanted.contains(*u)
                    && !self.in_flight.contains(*u)
                    && e.attempted.is_none_or(|at| at + ASKED_LATELY <= now)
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

/// `first`, doubled `times` times, at most `most`.
fn doubled(first: Duration, times: u32, most: Duration) -> Duration {
    first.saturating_mul(1 << times.min(16)).min(most)
}

/// A pause to `until`, or the one under way if it ends later.
fn extend(paused: Option<Instant>, until: Instant) -> Instant {
    paused.map_or(until, |p| p.max(until))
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

use crate::util::now_ms;

fn known_of(response: get_presence::v3::Response) -> Known {
    let checked_ts = now_ms();
    #[allow(deprecated)]
    let last_active_is_theirs = response.currently_active.is_none();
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
        last_active_is_theirs,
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
        last_active_is_theirs: false,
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
        // A proxy's page for a homeserver that is down may ask for an hour.
        (503, _) if matrix.retry_after_ms.is_some_and(|ms| ms > 0) => Outcome::Limited(
            Duration::from_millis(matrix.retry_after_ms.unwrap_or_default().max(1000).into())
                .min(MOST_BACKOFF),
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
    let method = if body.is_some() {
        matrix_sdk::reqwest::Method::PUT
    } else {
        matrix_sdk::reqwest::Method::GET
    };
    let path = ["presence", user.as_str(), "status"];
    client_request(client, method, &path, body, CHECK_TIMEOUT).await
}

/// A request of the backend's own to `/_matrix/client/v3/<path>`, as
/// [`presence_request`] describes, limited to `timeout`.
async fn client_request(
    client: &Client,
    method: matrix_sdk::reqwest::Method,
    path: &[&str],
    body: Option<serde_json::Value>,
    timeout: Duration,
) -> Result<Vec<u8>, BackendError> {
    let token = || {
        client
            .access_token()
            .ok_or_else(|| BackendError::internal("no access token for a presence request"))
    };
    let first = token()?;
    let (again, body_again) = (method.clone(), body.clone());
    match client_request_as(client, &first, method, path, body, timeout).await {
        Err(error) if super::auth::token_replaced(client, &first, &error).await => {
            client_request_as(client, &token()?, again, path, body_again, timeout).await
        }
        sent => sent,
    }
}

/// [`client_request`], once, with the access token `token`.
async fn client_request_as(
    client: &Client,
    token: &str,
    method: matrix_sdk::reqwest::Method,
    path: &[&str],
    body: Option<serde_json::Value>,
    timeout: Duration,
) -> Result<Vec<u8>, BackendError> {
    let url = request_url(client, path)?;
    within(timeout, async {
        // The homeserver's rate limit gate, shared with every request of the
        // SDK's.
        let sent = client.http_client().admitted(method.as_str(), &url).await;
        send_admitted(client, token, method, url, body, sent).await
    })
    .await
}

/// `/_matrix/client/v3/<path>` on the account's homeserver.
fn request_url(client: &Client, path: &[&str]) -> Result<url::Url, BackendError> {
    let mut url = client.homeserver();
    url.path_segments_mut()
        .map_err(|()| BackendError::internal("the homeserver's URL takes no path"))?
        .pop_if_empty()
        .extend(["_matrix", "client", "v3"])
        .extend(path);
    Ok(url)
}

/// Sends a request the homeserver's rate limit gate let through at `sent`,
/// and tells the gate how it was answered.
async fn send_admitted(
    client: &Client,
    token: &str,
    method: matrix_sdk::reqwest::Method,
    url: url::Url,
    body: Option<serde_json::Value>,
    sent: Instant,
) -> Result<Vec<u8>, BackendError> {
    // A body goes over the client for bodies, which never sends it again
    // on its own (`transport::configure`).
    let http = client.http_client();
    let (gated, reads) = (url.clone(), method == matrix_sdk::reqwest::Method::GET);
    let request = if body.is_some() {
        http.raw_for_bodies()
    } else {
        http.raw()
    }
    .request(method, url);
    let request = match body {
        Some(body) => request
            .header("Content-Type", "application/json")
            .body(body.to_string()),
        None => request,
    }
    .bearer_auth(token);
    let failed = |e| {
        http.unanswered(&gated, sent);
        crate::error::from_reqwest(&e)
    };
    let response = crate::util::send_logged(request).await.map_err(failed)?;
    let status = response.status().as_u16();
    let retry_after = response
        .headers()
        .get("retry-after")
        .map(|value| value.as_bytes().to_vec());
    let bytes = response.bytes().await.map_err(failed)?;
    let answer = if (200..300).contains(&status) {
        Ok(bytes.to_vec())
    } else {
        Err(error_answer(status, retry_after.as_deref(), &bytes))
    };
    // The homeserver's own limit on changes of presence is none on the
    // reads of it, which the gate would hold with them. And a read that
    // is refused holds nothing but presence, which waits by itself: not
    // the user's messages, nor the read markers that hold the account
    // online.
    let of_presence = answer.as_ref().is_err_and(|error| {
        let matrix = error.matrix.as_ref();
        reads && matches!(status, 429 | 503)
            || status == 429 && matrix.is_some_and(|m| m.errcode == "M_LIMIT_EXCEEDED")
    });
    if of_presence {
        http.unanswered(&gated, sent);
    } else {
        http.answered(&gated, sent, status, retry_after.as_deref(), &bytes);
    }
    answer
}

/// `request`, given up after `timeout`.
async fn within(
    timeout: Duration,
    request: impl Future<Output = Result<Vec<u8>, BackendError>>,
) -> Result<Vec<u8>, BackendError> {
    futures_util::pin_mut!(request);
    let timeout = sleep(timeout);
    futures_util::pin_mut!(timeout);
    match futures_util::future::select(request, timeout).await {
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
    let json: serde_json::Value = crate::util::from_json_slice(body).unwrap_or_default();
    let retry_after_ms = matrix_sdk::asked_wait(retry_after, body)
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

/// Whether `user` is a joined or invited member of a room the account is in.
async fn shares_a_room(active: &Active, user: &UserId) -> bool {
    for room in active.client.joined_rooms() {
        if let Some(member) = active.member_now(&room, user).await
            && matches!(
                member.membership,
                matrix_sdk::ruma::events::room::member::MembershipState::Join
                    | matrix_sdk::ruma::events::room::member::MembershipState::Invite
            )
        {
            return true;
        }
    }
    false
}

async fn fetch(client: &Client, user: &UserId) -> Result<get_presence::v3::Response, BackendError> {
    let bytes = presence_request(client, user, None).await?;
    response_of(&bytes)
}

fn response_of(bytes: &[u8]) -> Result<get_presence::v3::Response, BackendError> {
    let json: serde_json::Value = crate::util::from_json_slice(bytes)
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

/// How a homeserver takes the account's presence with the least writing,
/// learned once a session by its name.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Teller {
    /// From simplified sliding sync's parameter (Tuwunel): nothing else is
    /// sent.
    Sync,
    /// From an empty read marker, which takes the account online keeping its
    /// status message (Continuwuity).
    Marker,
    /// A homeserver that answered as neither (Synapse, or another): an empty
    /// read marker keeps a device online, and only a change takes it there,
    /// which sets the status message too.
    Change,
}

/// What the schedule needs to know of the account's own presence.
#[derive(Clone, Copy, Debug, Default)]
struct OwnView {
    /// The first check is to read the account's own presence back.
    probe: bool,
    /// Checks wait while the account's own presence is being read back,
    /// for at most one request's time.
    hold: bool,
    /// The app is in the background: nothing is asked.
    background: bool,
    /// The user is not in front of Dirac ([`IN_FRONT_FOR`]): nobody out of
    /// view is asked about, and no old answer asked for again.
    away: bool,
    /// The syncs are refused or not answered: nobody is asked about until
    /// they are.
    trouble: bool,
}

/// The account's own presence, as Dirac keeps it.
#[derive(Default)]
struct Own {
    /// How many windows show the account.
    windows: usize,
    /// When the last beat began that kept the account online.
    told: Option<(PresenceState, Instant)>,
    /// `told` was only recorded, in no room ([`untold`]): the homeserver
    /// heard nothing of it.
    unsent: bool,
    /// Reading the account's own presence back, once, to find a homeserver
    /// that keeps none.
    probe: Probe,
    /// How the account is kept online on this homeserver, once known.
    teller: Option<Teller>,
    /// Finding out the [`Teller`] failed or was not answered plainly, so many
    /// times: until it is known nothing is written, and it is asked again
    /// at `learn_at`.
    learn_failures: u32,
    learn_at: Option<Instant>,
    /// When the account's presence was last read by its own beats, since a
    /// window last showed it, and how long the read took to start.
    read_at: Option<Instant>,
    /// The account's state was set by hand (busy, or another of the
    /// homeserver's own): Dirac neither writes nor keeps the account online
    /// until a read finds one of the spec's again.
    deferring: bool,
    /// Synapse has this Dirac's device for sure: every beat came in time
    /// since a change took it there ([`Own::held`]).
    kept: bool,
    /// The homeserver limits changes of presence until then: none is sent.
    changes_after: Option<Instant>,
    /// The account this is, for its own row.
    user: Option<OwnedUserId>,
    /// Since when the homeserver has not taken what Dirac tells, with
    /// nothing taken in between.
    untaken_since: Option<Instant>,
    /// When a homeserver that kept no presence is looked at again.
    look_again: Option<Instant>,
    paused_until: Option<Instant>,
    failures: u32,
    /// Which of the account's rooms the read marker goes to: the next one
    /// after a room refused it.
    beat_room: usize,
    /// When the user last gave input in a window that shows the account
    /// (`presence.inUse`).
    last_input: Option<Instant>,
    /// How long after that the account is idle ([`crate::Host::idle_after`]).
    idle_after: Option<Duration>,
    /// When idle is told again on Continuwuity.
    idle_again: Option<Instant>,
    /// Input came after a while without: the account is read at once, so
    /// that it is online by what the read finds without waiting for the
    /// next read (Synapse and Continuwuity).
    read_now: bool,
}

impl Own {
    /// What the checks need to know: whether the first is the account's own
    /// read back, and whether they wait while it is under way. Nothing else
    /// of the account's own holds them: a failing beat leaves the others'
    /// presence to be asked about as usual.
    fn view(&self, background: bool, now: Instant) -> OwnView {
        OwnView {
            background,
            away: self
                .last_input
                .is_none_or(|at| now.saturating_duration_since(at) >= IN_FRONT_FOR),
            probe: self.probe == Probe::NotDone,
            hold: self.probe == Probe::InFlight,
            trouble: false,
        }
    }

    /// Whether a tell of `state` is to be read back afterwards.
    fn probes_after(&self, state: PresenceState) -> bool {
        state != PresenceState::Offline && matches!(self.probe, Probe::NotDone | Probe::Undecided)
    }

    fn idle_after(&self) -> Duration {
        self.idle_after.unwrap_or(crate::host::IDLE_AFTER)
    }

    /// Whether the user gave input in a window within the idle time.
    fn in_use(&self, now: Instant) -> bool {
        self.last_input
            .is_some_and(|at| now.saturating_duration_since(at) < self.idle_after())
    }

    /// When the account goes idle unless input comes first.
    fn idle_at(&self, now: Instant) -> Option<Instant> {
        let at = self.last_input? + self.idle_after();
        (at > now).then_some(at)
    }

    /// The state to tell while the account syncs: online while the user is
    /// at Dirac, idle otherwise, with a window or without. `Offline` means
    /// nothing is to be told (see [`own_due`]).
    fn wanted(&self, syncing: bool, now: Instant) -> PresenceState {
        if !syncing {
            PresenceState::Offline
        } else if self.in_use(now) {
            PresenceState::Online
        } else {
            PresenceState::Unavailable
        }
    }

    /// What the account's own row shows, from what this Dirac knows: online
    /// while its user is at it, and idle otherwise, as it runs. Whether the
    /// homeserver has caught up, or can be reached, changes nothing.
    fn row(&self, now: Instant) -> PresenceState {
        if self.in_use(now) && !self.deferring {
            PresenceState::Online
        } else {
            PresenceState::Unavailable
        }
    }

    /// The homeserver took what Dirac told, or had it already.
    fn taken(&mut self) {
        self.failures = 0;
        self.untaken_since = None;
    }

    /// The homeserver refused or left unanswered what Dirac told, or went
    /// on having the account otherwise.
    fn untaken(&mut self, now: Instant) {
        self.untaken_since.get_or_insert(now);
    }

    /// The homeserver took a read marker sent at `sent`, by `answered`. One
    /// that may have come too late for Synapse is followed by a read and a
    /// change at once.
    fn marked(&mut self, sent: Instant, answered: Instant) {
        self.read_now = false;
        let in_time = self.teller != Some(Teller::Change)
            || !self.unsent
                && self
                    .told
                    .is_some_and(|(_, at)| answered.saturating_duration_since(at) <= DEVICE_KEPT);
        self.unsent = false;
        self.told = in_time.then_some((PresenceState::Online, sent));
        self.kept = in_time && answered.saturating_duration_since(sent) <= BEAT_TAKES;
        if in_time {
            // It says nothing of Synapse's reads, which may go on failing.
            if self.teller != Some(Teller::Change) {
                self.failures = 0;
            }
            self.untaken_since = None;
        }
    }

    /// Whether a read marker sent now holds the account online at Synapse,
    /// or takes it there from idle: it does for a device Synapse still has.
    fn held(&self, now: Instant) -> bool {
        self.told.is_some_and(|(state, at)| {
            (self.kept || state == PresenceState::Unavailable && !self.unsent)
                && now.saturating_duration_since(at) + Duration::from_secs(1) < DEVICE_KEPT
        })
    }

    /// A request of the account's own failed: the next waits, ever longer.
    /// Never longer than a beat: a pause past Synapse's half minute would
    /// let the account go offline for as long. A read and the marker sent in
    /// its place that fail together are one failure.
    fn back_off(&mut self, now: Instant) {
        self.untaken(now);
        if self.paused_until.is_some_and(|until| until > now) {
            return;
        }
        self.failures = self.failures.saturating_add(1);
        self.paused_until = Some(now + backoff(self.failures, FIRST_BACKOFF).min(OWN_BEAT));
    }

    /// The homeserver answers about presence again after it did not: the
    /// next is not put off any longer. Whether there was something to put
    /// forward.
    fn answered_again(&mut self) -> bool {
        self.paused_until.take().is_some()
    }

    /// Whether the homeserver answers nothing: neither the syncs for a
    /// while, nor what the account last asked or told itself. Nothing is
    /// told then until the syncs are answered again.
    fn refused_with_the_syncs(&self, reach: Reach) -> bool {
        matches!(reach, Reach::Busy | Reach::Lost) && self.failures > 0
    }

    /// What the account's sync says (Tuwunel takes it): the state wanted
    /// only once a read found no state set by hand.
    fn for_sync(&self, wanted: PresenceState) -> PresenceState {
        if wanted != PresenceState::Offline && self.read_at.is_some() && !self.deferring {
            wanted
        } else {
            PresenceState::Offline
        }
    }
}

/// Where 2.0.0-alpha.5 remembered that it told an account idle. Nothing
/// writes it any more; it goes with the account.
pub(super) fn idle_key(slot: &str) -> String {
    format!("presence-idle/{slot}")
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
                untold: false,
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

    /// Whether the user gave input in a window that shows the account within
    /// the idle time.
    pub(crate) fn is_in_use(&self) -> bool {
        self.own.lock().unwrap().in_use(Instant::now())
    }

    /// The user gave input in a window that shows the account: online at
    /// once if it was idle, and for the idle time from now.
    pub(crate) fn in_use(&self) {
        let now = Instant::now();
        let was = {
            let mut own = self.own.lock().unwrap();
            let was = own.in_use(now);
            own.last_input = Some(now);
            if !was {
                own.read_now = true;
            }
            was
        };
        // Old answers are asked for again while the user is there.
        self.wake.notify_one();
        if !was {
            self.show_own();
            self.own_wake.notify_one();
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
        let schedule = self.schedule.lock().unwrap();
        let now = Instant::now();
        let mut seen = HashSet::new();
        users
            .into_iter()
            .filter(|u| seen.insert(*u))
            .filter_map(|u| schedule.shown(u, now))
            .collect()
    }

    /// These users did something, each at the time given (milliseconds
    /// since the epoch), just now or in a room's `history`
    /// ([`Schedule::seen_active`]).
    fn seen_active(&self, users: impl IntoIterator<Item = (OwnedUserId, u64)>, history: bool) {
        let changed = self
            .schedule
            .lock()
            .unwrap()
            .seen_active(users, history, Instant::now());
        if changed.is_empty() {
            return;
        }
        for shown in changed {
            let _ = self.answers.send(shown);
        }
        // To let them go in time.
        self.wake.notify_one();
    }

    /// Brings the account's own row up to what this Dirac knows of it.
    fn show_own(&self) {
        let now = Instant::now();
        let own = self.own.lock().unwrap();
        let Some(user) = own.user.clone() else { return };
        let row = own.row(now);
        let changed = self.schedule.lock().unwrap().set_own(&user, row, now);
        drop(own);
        if let Some(shown) = changed {
            let _ = self.answers.send(shown);
        }
    }

    fn disabled(&self) {
        self.own.lock().unwrap().look_again = Some(Instant::now() + OFF_LOOK_AGAIN);
        let cleared = {
            let mut schedule = self.schedule.lock().unwrap();
            schedule.disable(Instant::now());
            std::mem::take(&mut schedule.pending)
        };
        for answer in cleared {
            let _ = self.answers.send(answer);
        }
        self.own_shown.send_modify(|own| {
            own.disabled = true;
            own.untold = false;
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
        let mut own = presence.own.lock().unwrap().view(in_background(), now);
        own.trouble = active.reach.get() != Reach::Well;
        // Decided and counted under one lock: a check the account's own
        // state reads at the same time (`turn`) sees it.
        let (next, expired) = {
            let mut schedule = presence.schedule.lock().unwrap();
            let let_go = schedule.let_go(now);
            let next = match (schedule.next(now, own), let_go) {
                // With a list open, someone who did nothing more goes in
                // time also while nobody is to be asked about.
                (Next::Until(at), Some(go)) => Next::Until(at.min(go)),
                (Next::Idle, Some(go)) if !schedule.demands.is_empty() => Next::Until(go),
                (next, _) => next,
            };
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
                    let presence = &checking.presence;
                    // Continuwuity answers "not found" for a member no client
                    // of which ever said anything about its presence there:
                    // offline, as Synapse and Tuwunel answer for such a
                    // member (an older client's sync, which carries presence,
                    // gave every account one). Someone who shares no room
                    // with the account stays unknown, as everywhere.
                    let continuwuity = presence.own.lock().unwrap().teller == Some(Teller::Marker);
                    let outcome = match outcome {
                        Outcome::NotFound
                            if continuwuity && shares_a_room(&checking, &user).await =>
                        {
                            Outcome::Known(Known {
                                presence: PresenceState::Offline,
                                ..nothing_known()
                            })
                        }
                        other => other,
                    };
                    tracing::debug!(%user, ?kind, ?outcome, "presence checked");
                    let (changed, answers_again) = {
                        let mut schedule = presence.schedule.lock().unwrap();
                        let failed = schedule.failures > 0;
                        let changed = schedule.answered(&user, outcome, Instant::now());
                        schedule.trim(Instant::now());
                        (changed, failed && schedule.failures == 0)
                    };
                    if answers_again && presence.own.lock().unwrap().answered_again() {
                        presence.own_wake.notify_one();
                    }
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

/// Counts whoever does something in any of the account's rooms as there
/// ([`ACTIVE_FOR`]), for as long as the account is active: what a
/// homeserver says of someone, or keeps to itself, never outweighs a message
/// that just came from them.
pub(crate) async fn activity_task(active: Arc<Active>) {
    let presence = &active.presence;
    let mut updates = active.client.subscribe_to_all_room_updates_shared();
    loop {
        match updates.recv().await {
            Ok(updates) => {
                let now = now_ms();
                let mut seen: HashMap<OwnedUserId, u64> = HashMap::new();
                for (user, at) in updates.joined.values().flat_map(|room| deeds_in(room, now)) {
                    let latest = seen.entry(user).or_insert(at);
                    *latest = (*latest).max(at);
                }
                seen.remove(&active.user_id);
                presence.seen_active(seen, false);
            }
            // What was missed is in the events a list starts from.
            Err(broadcast::error::RecvError::Lagged(_)) => {}
            Err(broadcast::error::RecvError::Closed) => return,
        }
    }
}

/// The members a room's list asks about, in the order they are asked
/// about: those who sent the room's latest events, the latest first, then
/// the rest by power, then by name.
async fn roster(room: &Room, presence: &Presence, members: Vec<Member>) -> Vec<OwnedUserId> {
    let members: Vec<(OwnedUserId, Member)> = members
        .into_iter()
        .filter(|m| m.membership == Membership::Joined)
        .filter_map(|m| Some((OwnedUserId::try_from(m.user_id.as_str()).ok()?, m)))
        .collect();
    let mut recent: Vec<OwnedUserId> = Vec::new();
    if let Some((cache, _handles)) = crate::util::room_event_cache(room).await
        && let Ok(events) = cache.events().await
    {
        // Whoever wrote here a moment ago is there, also when that came
        // before this list was open.
        presence.seen_active(
            events
                .iter()
                .rev()
                .take(RECENT_EVENTS)
                .filter_map(|event| deed(event.raw().json().get()))
                .filter(|(user, _)| user != room.own_user_id()),
            true,
        );
        let mut seen = HashSet::new();
        for event in events.iter().rev().take(RECENT_EVENTS) {
            if let Some(sender) = event.sender()
                && seen.insert(sender.clone())
            {
                recent.push(sender);
            }
        }
    }
    let joined: HashSet<&UserId> = members.iter().map(|(user, _)| &**user).collect();
    recent.retain(|u| joined.contains(&**u));
    let first: HashSet<OwnedUserId> = recent.iter().cloned().collect();
    let mut rest: Vec<_> = members
        .iter()
        .filter(|(user, _)| !first.contains(user))
        .map(|(user, m)| {
            let name = m.display_name.as_deref().unwrap_or(user.localpart());
            (
                // None for a creator, above every level.
                std::cmp::Reverse(m.power_level.unwrap_or(i64::MAX)),
                name.to_lowercase(),
                user.clone(),
            )
        })
        .collect();
    rest.sort();
    recent.extend(rest.into_iter().map(|(_, _, u)| u));
    recent
}

impl Active {
    /// Loads the room's member list if it is not all here and was not
    /// fetched lately, then reads the presence roster.
    async fn sync_roster(&self, room: &Room, why: MembersFor) -> Vec<OwnedUserId> {
        self.fetch_members(room, why).await;
        let members = match self.members_now(room).await {
            Ok(members) => members,
            Err(error) => {
                tracing::warn!(room = %room.room_id(), %error, "could not read the members for presence");
                return Vec::new();
            }
        };
        roster(room, &self.presence, members).await
    }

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
            // Asked for by the member list the user has open.
            Some(room) => self.sync_roster(room, MembersFor::Lacking).await,
            None => Vec::new(),
        };
        let mut wanted: HashSet<OwnedUserId> = shown.iter().chain(&members).cloned().collect();
        let demand = presence.demand(shown.clone(), members);
        snap_known(emitter, presence, &wanted);

        // Set when the room's memberships changed, or the stored member list
        // is still marked missing: the list is synced if needed and read
        // again, at most every `ROSTER_EVERY`.
        let mut roster_behind = room.as_ref().is_some_and(|room| !room.are_members_synced());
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
                        snap_known(emitter, presence, &wanted);
                    } else {
                        emitter.diff(&upserts);
                    }
                }
                Woke::Update(Some((changed, active))) => {
                    roster_behind |=
                        changed || room.as_ref().is_some_and(|room| !room.are_members_synced());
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
                    let members = self.sync_roster(room, MembersFor::ItsOwn).await;
                    wanted = shown.iter().chain(&members).cloned().collect();
                    demand.set_roster(members);
                    snap_known(emitter, presence, &wanted);
                }
            }
        }
    }

    /// Whether a window shows the account now.
    pub(super) fn shown_in_a_window(&self) -> bool {
        self.shown_in_windows() > 0
    }

    /// How many windows show the account now.
    pub(super) fn shown_in_windows(&self) -> usize {
        self.presence.own.lock().unwrap().windows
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

/// Sends what is known of the presence of the users wanted: a partial
/// snapshot while some of them were never checked, whose presence comes
/// later as changes, so the UI keeps what it shows of them meanwhile.
fn snap_known(emitter: &Emitter, presence: &Presence, wanted: &HashSet<OwnedUserId>) {
    let known = presence.known(wanted);
    if known.len() < wanted.len() {
        emitter.snap_partial(&known);
    } else {
        emitter.snap(&known);
    }
}

/// Keeps the account's own presence for as long as the account is active.
pub(crate) async fn own_task(active: Arc<Active>, idle_after: Duration) {
    let presence = &active.presence;
    {
        let mut own = presence.own.lock().unwrap();
        own.idle_after = Some(idle_after);
        own.user = Some(active.user_id.clone());
    }
    presence.show_own();
    let mut sync_states = active.sync.state();
    let mut reaches = active.reach.subscribe();
    let mut last_reach = reaches.get();
    // What the account's sync says, from its start (`activate`).
    let mut in_sync = PresenceState::Offline;
    loop {
        // A window replaced by another (a reload) changes nothing.
        sleep(OWN_SETTLE).await;
        presence.show_own();
        // In the background (Android), the account is told nothing and its
        // sync says offline, so that the homeserver lets it go as it did
        // when Dirac 1.9's page was suspended; back in front, both return.
        let background = in_background();
        let syncing = matches!(sync_states.get(), SyncState::Running) && !background;
        let now = Instant::now();
        let reach = reaches.get();
        if reach != last_reach {
            last_reach = reach;
            // The checks of the others wait for it too.
            presence.wake.notify_one();
        }
        let (wanted, due, idle_at, teller, disabled) = {
            let mut own = presence.own.lock().unwrap();
            let schedule = presence.schedule.lock().unwrap();
            let wanted = own.wanted(syncing, now);
            if wanted == PresenceState::Offline {
                // Nothing told for a while: the state may have been set by
                // hand by the time it is again.
                own.read_at = None;
                own.deferring = false;
                own.untaken_since = None;
                own.kept = false;
            }
            if wanted != PresenceState::Unavailable {
                // Idle is told at once the next time.
                own.idle_again = None;
            }
            let due = if schedule.disabled {
                own.look_again
                    .filter(|_| wanted != PresenceState::Offline)
                    .map(|at| (at, Beat::LookAgain))
            } else if own.refused_with_the_syncs(reach) {
                None
            } else {
                own_next(&own, wanted, schedule.limited_at(now), now)
            };
            // The own row turns idle then, also while nothing is told.
            let idle_at = own.idle_at(now);
            let untold = !schedule.disabled
                && own
                    .untaken_since
                    .is_some_and(|at| now.saturating_duration_since(at) >= UNTOLD_AFTER);
            presence.own_shown.send_if_modified(|shown| {
                let changed = shown.untold != untold;
                shown.untold = untold;
                changed
            });
            (wanted, due, idle_at, own.teller, schedule.disabled)
        };
        let for_sync = if matches!(teller, None | Some(Teller::Change)) {
            // Synapse ignores what the sync says: a change of it would only
            // cancel both long polls and send them again.
            PresenceState::Offline
        } else if disabled {
            wanted
        } else {
            presence.own.lock().unwrap().for_sync(wanted)
        };
        if for_sync != in_sync {
            in_sync = for_sync;
            let _ = active
                .client
                .set_presence(sdk_state(for_sync), None, false)
                .await;
        }
        if teller == Some(Teller::Sync) && for_sync != PresenceState::Offline {
            // Tuwunel: the sync keeps the account online or idle from here.
            presence.own.lock().unwrap().taken();
            let turned = presence.own_shown.send_if_modified(|own| {
                let changed = own.presence != for_sync;
                own.presence = for_sync;
                changed
            });
            if turned && let Some(shown) = presence.schedule.lock().unwrap().told_own(for_sync, now)
            {
                let _ = presence.answers.send(shown);
            }
        }
        if let Some((at, beat)) = due
            && at <= now
        {
            match beat {
                Beat::Learn => learn_teller(&active).await,
                Beat::Read => read_own(&active).await,
                Beat::Marker => {
                    if still_wanted(&active) == PresenceState::Online {
                        send_marker(&active).await;
                    }
                }
                Beat::LookAgain => look_again(&active).await,
            }
            continue;
        }
        let woken = presence.own_wake.notified();
        let sync_changed =
            futures_util::future::select(Box::pin(sync_states.next()), Box::pin(reaches.next()));
        futures_util::pin_mut!(woken);
        let changed = futures_util::future::select(woken, sync_changed);
        let wake_at = match (due.map(|(at, _)| at), idle_at) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        match wake_at {
            Some(at) => {
                let slept = sleep(at.saturating_duration_since(now));
                futures_util::pin_mut!(slept);
                futures_util::future::select(changed, slept).await;
            }
            None => {
                changed.await;
            }
        }
    }
}

/// What the account's own beats do next.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Beat {
    /// Find out the homeserver's [`Teller`].
    Learn,
    /// Read the account's presence, and act on it ([`read_own`]).
    Read,
    /// Hold the account online with a read marker alone ([`Own::held`]).
    Marker,
    /// Look whether a homeserver that kept no presence does now.
    LookAgain,
}

/// When the account's own beats do what next, if anything. With the sync
/// stopped, nothing is done at all: the homeserver's own timeout takes the
/// account offline, as it did when Dirac 1.9 stopped syncing.
///
/// - The account's presence is read first.
/// - Then the homeserver's [`Teller`] is found out; until it is known,
///   nothing is written, and it is asked again later.
/// - Tuwunel: nothing more, but a read every [`OWN_READ_UNSURE`] while a
///   state set by hand holds.
/// - Continuwuity: online, a read and a read marker every [`MARKER_BEAT`];
///   idle, a read and a change every [`IDLE_TOLD_KEPT`].
/// - Otherwise (Synapse): a read and a change, then online a read marker
///   every [`OWN_BEAT`] with a read after every second one, and idle a read
///   and a change every [`OWN_BEAT`].
fn own_due(own: &Own, wanted: PresenceState, now: Instant) -> Option<(Instant, Beat)> {
    if wanted == PresenceState::Offline {
        return None;
    }
    let Some(read_at) = own.read_at else {
        return Some((now, Beat::Read));
    };
    let Some(teller) = own.teller else {
        return Some((own.learn_at.unwrap_or(now), Beat::Learn));
    };
    let idle = wanted == PresenceState::Unavailable;
    let read_every = |every: Duration| (read_at + every, Beat::Read);
    Some(match teller {
        _ if own.deferring => read_every(OWN_READ_UNSURE),
        Teller::Sync => return None,
        Teller::Change if !idle && own.held(now) => match own.told {
            Some((PresenceState::Online, at)) if at >= read_at + OWN_READ_KEPT => (now, Beat::Read),
            Some((PresenceState::Online, at)) => (at + OWN_BEAT, Beat::Marker),
            _ => (now, Beat::Marker),
        },
        Teller::Change => {
            let at = match own.told {
                _ if !idle && own.read_now => now,
                Some((state, at)) if state == wanted => at + OWN_BEAT,
                _ => (read_at + IDLE_RETRY).max(now),
            };
            (
                own.changes_after.map_or(at, |until| until.max(at)),
                Beat::Read,
            )
        }
        // Back from idle: online at once, by what a read finds.
        _ if !idle
            && (own.read_now || matches!(own.told, Some((PresenceState::Unavailable, _)))) =>
        {
            (now, Beat::Read)
        }
        Teller::Marker if idle => (
            own.idle_again
                .map_or((read_at + IDLE_RETRY).max(now), |at| {
                    at.max(read_at + OWN_READ_UNSURE)
                }),
            Beat::Read,
        ),
        Teller::Marker => read_every(MARKER_BEAT),
    })
}

/// [`own_due`], put off until a pause of the account's own is over, and a
/// read until the homeserver's limit (`limited`) is. The read markers that
/// hold the account online wait for neither, nor for a read that does. A
/// pause of the others' checks for a failure puts nothing off.
fn own_next(
    own: &Own,
    wanted: PresenceState,
    limited: Option<Instant>,
    now: Instant,
) -> Option<(Instant, Beat)> {
    let (at, beat) = own_due(own, wanted, now)?;
    if beat == Beat::Marker {
        return Some((at, beat));
    }
    let at = at
        .max(limited.unwrap_or(at))
        .max(own.paused_until.unwrap_or(at));
    let holds = own.teller == Some(Teller::Change)
        && wanted == PresenceState::Online
        && !own.deferring
        && own.held(now);
    match own.told {
        Some((_, told)) if holds && told + OWN_BEAT <= at => Some((told + OWN_BEAT, Beat::Marker)),
        _ => Some((at, beat)),
    }
}

/// Whether a homeserver's answer at its own `server_version` endpoint
/// names `name`.
fn names(answer: &serde_json::Value, name: &str) -> bool {
    answer
        .get("name")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|named| named.eq_ignore_ascii_case(name))
}

/// What a homeserver's own `server_version` endpoint answered.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Named {
    /// It names the homeserver asked about.
    Yes,
    /// A plain answer that it is not: another name, or no such endpoint
    /// (404 or 405).
    No,
    /// No plain answer: a failure, a time out, a redirect, an error of the
    /// server or an answer that is not the endpoint's. Nothing is decided.
    Unsure,
    /// A limit: asked again after this long.
    Limited(Duration),
}

/// Learns how the homeserver takes the account's presence ([`Teller`]):
/// what Synapse offers tells it by one request. Tuwunel and Continuwuity
/// name themselves at `/_tuwunel/server_version` and
/// `/_continuwuity/server_version`, which other homeservers answer with a
/// 404. Only plain answers decide; anything else leaves the homeserver
/// unknown, so that nothing is written, and the question is asked again
/// after [`LEARN_AGAIN`], doubling. A limit (429) pauses every presence
/// request, and the question is asked again after it.
async fn learn_teller(active: &Active) {
    let presence = &active.presence;
    let mut teller = Some(Teller::Change);
    let others = [
        ("/_tuwunel/server_version", "tuwunel", Teller::Sync),
        (
            "/_continuwuity/server_version",
            "continuwuity",
            Teller::Marker,
        ),
    ];
    let synapse = offers_as_synapse(active).await;
    for (path, name, named) in others.into_iter().filter(|_| !synapse) {
        turn(presence).await;
        match server_named(active, path, name).await {
            Named::Yes => {
                teller = Some(named);
                break;
            }
            Named::No => {}
            Named::Unsure => teller = None,
            Named::Limited(pause) => {
                let now = Instant::now();
                presence.schedule.lock().unwrap().limited(now + pause, now);
                presence.wake.notify_one();
                return;
            }
        }
    }
    // No plain answer (a browser sees a failure where the homeserver's 404
    // lacks the headers it needs): what the homeserver does tells instead.
    if teller.is_none() {
        teller = observe(active).await;
    }
    let mut own = presence.own.lock().unwrap();
    match teller {
        Some(teller) => {
            own.teller = Some(teller);
            own.learn_failures = 0;
            own.learn_at = None;
            if teller != Teller::Sync {
                // Read again at once, now that it is known what follows a
                // read. (Not on Tuwunel, whose sync would say offline for a
                // moment.)
                own.read_at = None;
            }
            tracing::info!(?teller, "how the homeserver takes the account's presence");
        }
        None => {
            own.learn_failures = own.learn_failures.saturating_add(1);
            own.untaken(Instant::now());
            own.learn_at =
                Some(Instant::now() + backoff(own.learn_failures, LEARN_AGAIN).min(MOST_BACKOFF));
            tracing::debug!("the homeserver did not say what it is: nothing written");
        }
    }
}

/// Whether the homeserver lists, among what it offers
/// (`/_matrix/client/versions`, which a browser can always read), the
/// feature flags only Synapse has: which rooms it makes encrypted by itself.
async fn offers_as_synapse(active: &Active) -> bool {
    let mut url = active.client.homeserver();
    url.set_path("/_matrix/client/versions");
    let ask = async {
        let request = active.client.http_client().raw().get(url);
        let response = crate::util::send_logged(request).await.ok()?;
        let bytes = response.bytes().await.ok()?;
        crate::util::from_json_slice::<serde_json::Value>(&bytes).ok()
    };
    futures_util::pin_mut!(ask);
    let timeout = sleep(CHECK_TIMEOUT);
    futures_util::pin_mut!(timeout);
    match futures_util::future::select(ask, timeout).await {
        Either::Left((Some(offered), _)) => synapse_s_own(&offered),
        _ => false,
    }
}

fn synapse_s_own(offered: &serde_json::Value) -> bool {
    offered["unstable_features"]
        .as_object()
        .is_some_and(|features| features.contains_key("io.element.e2ee_forced.public"))
}

/// How long after a read marker the account is read to see what the
/// homeserver made of it.
const OBSERVE_AFTER: Duration = Duration::from_secs(3);

/// Finds the [`Teller`] of a homeserver that did not say what it is, by
/// what it does. Tuwunel and Continuwuity answer for an account their sync
/// or a read marker took online with `currently_active` and no
/// `last_active_ago`; Synapse always gives an online account its
/// `last_active_ago`. So: a read, and unless that shows it already, an
/// empty read marker (no homeserver of the three takes it as a receipt) and
/// a read again. That answer decides [`Teller::Marker`], which only reads
/// and sends markers and never changes anything; an account still offline
/// after the marker decides [`Teller::Change`] (Synapse takes no account
/// online from a marker), or [`Teller::Sync`] where Tuwunel says so, whose
/// marker does nothing after a sync that said offline. Anything else (online by another device, no room
/// for the marker, a failure, a 404 after the marker, a state set by hand)
/// decides nothing, and nothing is written.
async fn observe(active: &Active) -> Option<Teller> {
    /// The account's presence as the homeserver answers it: `Some(None)`
    /// for "not found", Continuwuity's answer for an account that never had
    /// presence there (which the marker below gives it), `None` when it
    /// could not be read.
    async fn read(active: &Active) -> Option<Option<get_presence::v3::Response>> {
        turn(&active.presence).await;
        if still_wanted(active) == PresenceState::Offline {
            return None;
        }
        let path = ["presence", active.user_id.as_str(), "status"];
        match client_request(
            &active.client,
            matrix_sdk::reqwest::Method::GET,
            &path,
            None,
            OWN_TIMEOUT,
        )
        .await
        .and_then(|bytes| response_of(&bytes))
        {
            Ok(response) => Some(Some(response)),
            Err(error) if error.matrix.as_ref().is_some_and(|m| m.status == 404) => Some(None),
            Err(_) => None,
        }
    }
    if read(active).await?.is_some_and(|read| conduit_like(&read)) {
        return Some(Teller::Marker);
    }
    if active.client.joined_rooms().is_empty() {
        return None;
    }
    turn(&active.presence).await;
    send_marker(active).await;
    sleep(OBSERVE_AFTER).await;
    let teller = after_marker(&read(active).await??)?;
    tracing::info!(?teller, "the homeserver's way found by what it does");
    Some(teller)
}

/// The [`Teller`] of a homeserver that answers `read` about the account after
/// an empty read marker.
fn after_marker(read: &get_presence::v3::Response) -> Option<Teller> {
    #[allow(deprecated)]
    let active = read.currently_active;
    match (&read.presence, active) {
        _ if conduit_like(read) => Some(Teller::Marker),
        // Synapse leaves the field out of an offline answer.
        (SdkPresence::Offline, None) => Some(Teller::Change),
        (SdkPresence::Offline, Some(_)) => Some(Teller::Sync),
        _ => None,
    }
}

/// Whether an answer about the account is one Tuwunel or Continuwuity gives
/// for an account their sync or a read marker keeps online.
fn conduit_like(read: &get_presence::v3::Response) -> bool {
    #[allow(deprecated)]
    let active = read.currently_active == Some(true);
    read.presence == SdkPresence::Online && active && read.last_active_ago.is_none()
}

/// What the homeserver answers at `path` about being `name`.
async fn server_named(active: &Active, path: &str, name: &str) -> Named {
    let mut url = active.client.homeserver();
    url.set_path(path);
    let ask = async {
        let request = active.client.http_client().raw().get(url);
        let Ok(response) = crate::util::send_logged(request).await else {
            return Named::Unsure;
        };
        let status = response.status().as_u16();
        if status == 429 {
            let retry_after = response
                .headers()
                .get("retry-after")
                .map(|value| value.as_bytes().to_vec());
            let body = response.bytes().await.unwrap_or_default();
            return match outcome_of_error(error_answer(429, retry_after.as_deref(), &body)) {
                Outcome::Limited(pause) => Named::Limited(pause),
                _ => Named::Limited(LIMITED),
            };
        }
        // A redirect followed elsewhere is not the homeserver's answer.
        let redirected = response.url().path() != path;
        match status {
            404 | 405 if !redirected => Named::No,
            200..=299 if !redirected => {
                let Ok(bytes) = response.bytes().await else {
                    return Named::Unsure;
                };
                match crate::util::from_json_slice::<serde_json::Value>(&bytes) {
                    Ok(answer) if answer.get("name").and_then(|n| n.as_str()).is_some() => {
                        if names(&answer, name) {
                            Named::Yes
                        } else {
                            Named::No
                        }
                    }
                    _ => Named::Unsure,
                }
            }
            _ => Named::Unsure,
        }
    };
    futures_util::pin_mut!(ask);
    let timeout = sleep(CHECK_TIMEOUT);
    futures_util::pin_mut!(timeout);
    match futures_util::future::select(ask, timeout).await {
        Either::Left((named, _)) => named,
        Either::Right(_) => Named::Unsure,
    }
}

fn sdk_state(state: PresenceState) -> SdkPresence {
    match state {
        PresenceState::Online => SdkPresence::Online,
        PresenceState::Unavailable => SdkPresence::Unavailable,
        PresenceState::Offline | PresenceState::Unknown => SdkPresence::Offline,
    }
}

/// The state to tell now: `Offline` (nothing) unless the account syncs and
/// the app is not in the background.
fn still_wanted(active: &Active) -> PresenceState {
    let syncing = matches!(active.sync.state().get(), SyncState::Running) && !in_background();
    active
        .presence
        .own
        .lock()
        .unwrap()
        .wanted(syncing, Instant::now())
}

/// Whether a state the account reads as was set by hand (or by the
/// homeserver for the user): any the spec does not name, such as busy. Dirac
/// then stands back. An `unavailable` is what a client nobody is at says,
/// another Dirac of the account's among them: whoever is at this one
/// outweighs it, as with Dirac 1.9's classic `/sync`.
fn set_by_hand(state: &SdkPresence) -> bool {
    !matches!(
        state,
        SdkPresence::Online | SdkPresence::Offline | SdkPresence::Unavailable
    )
}

/// Reads the account's own presence, and acts on it:
///
/// - a refusal that says presence is off is a homeserver that keeps none; a
///   404 or a failure decides and writes nothing;
/// - a state set by hand ([`set_by_hand`]) makes Dirac stand back: no read
///   marker, no change, and the sync says offline (Tuwunel), until a later
///   read finds another;
/// - on a homeserver that takes a change, the change follows the read, unless
///   read markers hold the account online;
/// - on Continuwuity, the read marker follows the read, or idle a change.
async fn read_own(active: &Active) {
    let presence = &active.presence;
    let client = &active.client;
    let began = Instant::now();
    if !read_turn(presence).await {
        return;
    }
    let wanted = still_wanted(active);
    if wanted == PresenceState::Offline {
        return;
    }
    presence.own.lock().unwrap().read_now = false;
    let path = ["presence", active.user_id.as_str(), "status"];
    let asked = Instant::now();
    let read = client_request(
        client,
        matrix_sdk::reqwest::Method::GET,
        &path,
        None,
        OWN_TIMEOUT,
    )
    .await
    .and_then(|bytes| response_of(&bytes));
    let read_took = asked.elapsed();
    let response = match read {
        Ok(response) => response,
        Err(error) if matches!(outcome_of_error(error.clone()), Outcome::Disabled) => {
            presence.disabled();
            return;
        }
        // Continuwuity's answer for an account that never had presence or
        // shares no room, and Tuwunel's for a read that crosses a change:
        // nothing is known, so nothing is written; read again later.
        Err(error) if error.matrix.as_ref().is_some_and(|m| m.status == 404) => {
            tracing::debug!("the account's own presence is not found: nothing changed");
            let (teller, back) = {
                let mut own = presence.own.lock().unwrap();
                own.read_at = Some(began);
                if own.teller == Some(Teller::Change) {
                    own.back_off(Instant::now());
                }
                (
                    own.teller,
                    matches!(own.told, Some((PresenceState::Unavailable, _))),
                )
            };
            // On Continuwuity the account never had presence (or is in no
            // room, where no marker goes): the marker gives it one, or idle
            // a change, with no status message to keep. Back from idle, the
            // marker goes everywhere else too.
            if matches!(teller, None | Some(Teller::Sync))
                && back
                && wanted == PresenceState::Online
            {
                send_marker(active).await;
            } else if teller == Some(Teller::Marker) {
                if wanted == PresenceState::Online {
                    send_marker(active).await;
                } else {
                    change_state(active, wanted, None, began).await;
                }
            }
            return;
        }
        Err(error) => {
            own_failed(presence, error);
            // Without the status message no change is made; a device Synapse
            // still has is held by a marker, however late.
            let lapsed = {
                let own = presence.own.lock().unwrap();
                own.teller == Some(Teller::Change) && !own.held(Instant::now())
            };
            if lapsed && wanted == PresenceState::Online {
                send_marker(active).await;
            }
            return;
        }
    };
    let now = Instant::now();
    tracing::info!(state = ?response.presence, ?read_took, "own presence read");
    let online = response.presence == SdkPresence::Online;
    // Online by another device, as far as is known here.
    let online_elsewhere = online
        && wanted == PresenceState::Unavailable
        && presence.own.lock().unwrap().teller == Some(Teller::Marker)
        && active.has_other_devices().await;
    let (teller, deferring, change) = {
        let mut own = presence.own.lock().unwrap();
        own.read_at = Some(began);
        own.deferring = set_by_hand(&response.presence);
        if own.deferring || (online && wanted == PresenceState::Online) {
            own.untaken_since = None;
        }
        if !online && matches!(own.told, Some((PresenceState::Online, _))) {
            own.kept = false;
        }
        let bare = response.presence == SdkPresence::Offline && response.last_active_ago.is_none();
        if !bare || own.teller == Some(Teller::Sync) {
            if own.probe != Probe::InFlight {
                own.probe = Probe::Done;
            }
        } else if own.probe == Probe::NotDone {
            own.probe = Probe::Undecided;
        }
        let change = !own.deferring
            && own.teller == Some(Teller::Marker)
            && wanted == PresenceState::Unavailable
            && !online_elsewhere
            && read_took <= FRESH_READ
            || !own.deferring
                && own.teller == Some(Teller::Change)
                && !(wanted == PresenceState::Online && own.held(now))
                && own.changes_after.is_none_or(|until| until <= now);
        if online_elsewhere {
            own.idle_again = Some(now + ONLINE_LOOK_AGAIN);
            own.untaken_since = None;
        }
        // What is written next, taken or refused, says how long the one
        // after it waits.
        let marker =
            !own.deferring && own.teller == Some(Teller::Marker) && wanted == PresenceState::Online;
        if !change && !marker {
            own.failures = 0;
        }
        (own.teller, own.deferring, change)
    };
    if deferring {
        tracing::debug!(state = ?response.presence, "the account's state was set by hand: Dirac stands back");
    }
    #[allow(deprecated)]
    let status_msg = response.status_msg.clone().filter(|s| !s.is_empty());
    // Shown as Dirac keeps the account, online or idle, as the homeserver
    // reads it otherwise.
    let shown = if deferring || teller.is_none() {
        state_of(&response.presence)
    } else {
        wanted
    };
    own_answer(
        presence,
        &active.user_id,
        Outcome::Known(known_of(response)),
    );
    presence.own_shown.send_modify(|own| own.presence = shown);
    presence.own_wake.notify_one();
    presence.wake.notify_one();
    if deferring || teller.is_none() {
        return;
    }
    if change {
        if presence
            .schedule
            .lock()
            .unwrap()
            .limited_at(Instant::now())
            .is_some()
            || still_wanted(active) != wanted
        {
            return;
        }
        change_state(active, wanted, status_msg, began).await;
    } else if wanted == PresenceState::Online && teller == Some(Teller::Marker) {
        send_marker(active).await;
    }
}

/// Takes the account online or idle with a change carrying `status_msg`,
/// the one a read found an instant ago, at once and outside the pace, so
/// that the time between the two is as short as the homeserver allows. One
/// that cannot go at once ([`send_change`]) is dropped, and the next beat
/// reads again.
async fn change_state(
    active: &Active,
    state: PresenceState,
    status_msg: Option<String>,
    began: Instant,
) {
    let presence = &active.presence;
    if untold(active, state) {
        return;
    }
    let sent = Instant::now();
    let Some(result) = send_change(active, state, status_msg).await else {
        if still_wanted(active) == state {
            presence.own.lock().unwrap().untaken(Instant::now());
        }
        return;
    };
    match result {
        Ok(_) => {
            let probe = {
                let mut own = presence.own.lock().unwrap();
                let turned = own.told.is_none_or(|(told, _)| told != state);
                own.told = Some((state, began));
                own.unsent = false;
                own.kept = sent.elapsed() <= BEAT_TAKES;
                if state == PresenceState::Unavailable {
                    own.idle_again = Some(Instant::now() + IDLE_TOLD_KEPT);
                }
                own.taken();
                if turned
                    && let Some(shown) = presence.schedule.lock().unwrap().told_own(state, sent)
                {
                    let _ = presence.answers.send(shown);
                }
                let probe = own.probes_after(state);
                if probe {
                    own.probe = Probe::InFlight;
                }
                probe
            };
            presence.own_shown.send_modify(|own| own.presence = state);
            tracing::info!(?state, "own presence changed");
            if probe {
                turn(presence).await;
                self::probe(active).await;
            }
            presence.wake.notify_one();
        }
        Err(error) if matches!(outcome_of_error(error.clone()), Outcome::Disabled) => {
            presence.disabled();
        }
        // Synapse limits changes apart from everything else: only they wait.
        Err(error)
            if presence.own.lock().unwrap().teller == Some(Teller::Change)
                && matches!(outcome_of_error(error.clone()), Outcome::Limited(_)) =>
        {
            if let Outcome::Limited(pause) = outcome_of_error(error) {
                let now = Instant::now();
                let mut own = presence.own.lock().unwrap();
                own.changes_after = Some(now + pause);
                own.untaken(now);
            }
        }
        Err(error) => {
            // Read again, and change again, once the failure's pause is over.
            {
                let mut own = presence.own.lock().unwrap();
                if own.teller != Some(Teller::Change) {
                    own.read_at = None;
                }
            }
            own_failed(presence, error);
        }
    }
}

/// Sends a change of the account's presence to `state`, with `status_msg`,
/// the one a read found an instant ago. `None`: it did not go, or was not
/// taken, and is not to be sent later either.
///
/// Nothing is waited for between what is sent and the request: another
/// device may have set a status message meanwhile, which only a new read
/// tells, or the user come back. So a change goes only while the
/// homeserver's rate limit gate is open, and is not repeated once the access
/// token ran out.
async fn send_change(
    active: &Active,
    state: PresenceState,
    status_msg: Option<String>,
) -> Option<Result<Vec<u8>, BackendError>> {
    let client = &active.client;
    let path = ["presence", active.user_id.as_str(), "status"];
    let url = match request_url(client, &path) {
        Ok(url) => url,
        Err(error) => return Some(Err(error)),
    };
    let token = client.access_token()?;
    let Some(sent) = client.http_client().admitted("PUT", &url).now_or_never() else {
        tracing::debug!("the homeserver takes no requests: own presence not changed");
        return None;
    };
    if still_wanted(active) != state {
        return None;
    }
    let mut body = serde_json::json!({ "presence": sdk_state(state).as_str() });
    if let Some(status_msg) = status_msg {
        body["status_msg"] = status_msg.into();
    }
    let method = matrix_sdk::reqwest::Method::PUT;
    let change = send_admitted(client, &token, method, url, Some(body), sent);
    match within(OWN_TIMEOUT, change).await {
        Err(error) if super::auth::token_replaced(client, &token, &error).await => None,
        answer => Some(answer),
    }
}

/// Sends an empty read marker to one of the account's rooms: it moves no
/// receipt, read marker, count or status message on any of the three
/// homeservers. It takes the account online on Continuwuity, and on Synapse
/// a device it still has ([`Own::held`]).
/// In no room, nothing is sent (nobody can see the account's presence).
async fn send_marker(active: &Active) {
    let presence = &active.presence;
    let client = &active.client;
    let rooms = client.joined_rooms();
    let now = Instant::now();
    if rooms.is_empty() {
        untold(active, PresenceState::Online);
        return;
    }
    let index = presence.own.lock().unwrap().beat_room % rooms.len();
    let room_id = rooms[index].room_id().to_owned();
    let path = ["rooms", room_id.as_str(), "read_markers"];
    let sent = client_request(
        client,
        matrix_sdk::reqwest::Method::POST,
        &path,
        Some(serde_json::json!({})),
        OWN_TIMEOUT,
    )
    .await;
    match sent {
        Ok(_) => {
            {
                let mut own = presence.own.lock().unwrap();
                own.marked(now, Instant::now());
            }
            presence
                .own_shown
                .send_modify(|own| own.presence = PresenceState::Online);
        }
        Err(error) => {
            {
                let mut own = presence.own.lock().unwrap();
                if error.matrix.as_ref().is_some_and(|m| m.status == 403) {
                    // Left since the list was read: another room next time.
                    own.beat_room += 1;
                }
                if own.teller == Some(Teller::Change) {
                    // A read and a change next, once the pause is over.
                    own.told = None;
                    own.back_off(now);
                    return;
                }
            }
            own_failed(presence, error);
        }
    }
}

/// Whether `state` goes untold because the account is in no room, where
/// nobody sees its presence: recorded as told, so that it is looked at
/// again only as often as it is told.
fn untold(active: &Active, state: PresenceState) -> bool {
    if !active.client.joined_rooms().is_empty() {
        return false;
    }
    tracing::debug!("the account is in no room: its presence is not told");
    let now = Instant::now();
    {
        let mut own = active.presence.own.lock().unwrap();
        if state == PresenceState::Unavailable {
            own.idle_again = Some(now + IDLE_TOLD_KEPT);
        } else {
            own.read_now = false;
        }
        own.told = Some((state, now));
        own.unsent = true;
        own.kept = false;
        own.taken();
    }
    active
        .presence
        .own_shown
        .send_modify(|own| own.presence = state);
    true
}

/// Looks whether a homeserver found to keep no presence does now, with what
/// found it out: the account told (on a homeserver that takes a change) and
/// read. An answer that says anything begins presence again.
async fn look_again(active: &Active) {
    let presence = &active.presence;
    // `None`: it could not be read, which says nothing.
    let says = async || match fetch(&active.client, &active.user_id).await {
        Ok(read) => Some(!known_of(read).says_nothing()),
        Err(_) => None,
    };
    let keeps = read_turn(presence).await && {
        let said = says().await;
        let wanted = still_wanted(active);
        if said == Some(false)
            && presence.own.lock().unwrap().teller == Some(Teller::Change)
            && wanted != PresenceState::Offline
        {
            // It has nothing of the account, so no status message to keep.
            let _ = send_change(active, wanted, None).await;
            says().await == Some(true)
        } else {
            said == Some(true)
        }
    };
    {
        let mut own = presence.own.lock().unwrap();
        own.look_again = (!keeps).then(|| Instant::now() + OFF_LOOK_AGAIN);
        if keeps {
            own.read_at = None;
            own.probe = Probe::Done;
        }
    }
    if keeps {
        tracing::info!("the homeserver keeps presence again");
        presence.schedule.lock().unwrap().disabled = false;
        presence.own_shown.send_modify(|own| own.disabled = false);
        presence.wake.notify_one();
        presence.own_wake.notify_one();
    }
}

/// Records an answer about the account's own presence, as for any user's.
fn own_answer(presence: &Presence, user: &UserId, outcome: Outcome) {
    let changed = {
        let mut schedule = presence.schedule.lock().unwrap();
        schedule.in_flight.insert(user.to_owned());
        schedule.answered(user, outcome, Instant::now())
    };
    if let Some(changed) = changed {
        let _ = presence.answers.send(changed);
    }
}

/// Waits until a read of the account's own may be sent, and counts it: it
/// keeps to [`OWN`], and to the pause of a limit.
async fn turn(presence: &Presence) {
    while !read_turn(presence).await {
        let until = presence.schedule.lock().unwrap().limited_at(Instant::now());
        if let Some(until) = until {
            sleep(until.saturating_duration_since(Instant::now())).await;
        }
    }
}

/// [`turn`] for a read or a change of the account's own beats: `false`,
/// uncounted, when a limit is under way. They do not sit it out, which
/// would hold the beats after them; they come up again once it is over.
async fn read_turn(presence: &Presence) -> bool {
    loop {
        let now = Instant::now();
        let free = {
            let mut schedule = presence.schedule.lock().unwrap();
            if schedule.limited_at(now).is_some() {
                return false;
            }
            let free = schedule.own_sent.free_at(OWN, now);
            if free <= now {
                schedule.own_sent.record(now);
            }
            free
        };
        if free <= now {
            return true;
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
    let told = presence.own.lock().unwrap().told.map(|(state, _)| state);
    let mut looks = 1;
    let (outcome, after) = loop {
        let result = fetch(&active.client, &active.user_id).await;
        // A refusal says plainly that presence is off; a bare `offline` may
        // be a homeserver that has not caught up with what it was told.
        let plain = result.is_err();
        let read = read_back(told, result);
        if plain || !matches!(read.0, Outcome::Disabled) || looks == OFF_READS {
            break read;
        }
        looks += 1;
        sleep(OFF_READ_AFTER).await;
    };
    tracing::debug!(?outcome, ?after, "own presence read back");
    if matches!(outcome, Outcome::Disabled) {
        tracing::info!("the homeserver keeps no presence; not asking again for a while");
        presence.disabled();
    } else {
        own_answer(presence, &active.user_id, outcome);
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
        {
            let mut own = presence.own.lock().unwrap();
            own.failures = own.failures.saturating_add(1);
            own.untaken(now);
        }
        presence.wake.notify_one();
    } else {
        presence.own.lock().unwrap().back_off(now);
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
        active.extend(
            ephemeral_users(event.json().get(), 0)
                .into_iter()
                .map(|(user, _)| user),
        );
    }
    active.sort();
    active.dedup();
    active
}

/// Who did something themselves in a sync's update of a room, and when:
/// wrote, reacted or edited, types now, or read. `now` and the times are in
/// milliseconds since the epoch.
fn deeds_in(updates: &matrix_sdk::sync::JoinedRoomUpdate, now: u64) -> Vec<(OwnedUserId, u64)> {
    let mut deeds: Vec<_> = updates
        .timeline
        .events
        .iter()
        .filter_map(|e| deed(e.raw().json().get()))
        .collect();
    for event in &updates.ephemeral {
        deeds.extend(ephemeral_users(event.json().get(), now));
    }
    deeds
}

/// Who sent an event, and when, if it is something they did at a client. A
/// state event is not: a join, a name or a room's setting may come from a
/// homeserver or an administrator.
fn deed(json: &str) -> Option<(OwnedUserId, u64)> {
    #[derive(serde::Deserialize)]
    struct Sent {
        sender: OwnedUserId,
        origin_server_ts: u64,
        state_key: Option<serde::de::IgnoredAny>,
    }
    let sent: Sent = serde_json::from_str(json).ok()?;
    sent.state_key
        .is_none()
        .then_some((sent.sender, sent.origin_server_ts))
}

/// The users named by a typing notice, at `now`, or by a receipt, at its
/// time.
fn ephemeral_users(json: &str, now: u64) -> Vec<(OwnedUserId, u64)> {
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
    let named: Vec<(&str, u64)> = match event.event_type.as_str() {
        "m.typing" => event.content["user_ids"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|u| u.as_str())
            .map(|u| (u, now))
            .collect(),
        // Event ID → receipt type → user ID → when.
        "m.receipt" => event
            .content
            .as_object()
            .into_iter()
            .flat_map(|events| events.values())
            .filter_map(|types| types.as_object())
            .flat_map(|types| types.values())
            .filter_map(|users| users.as_object())
            .flatten()
            .map(|(user, receipt)| (user.as_str(), receipt["ts"].as_u64().unwrap_or(0)))
            .collect(),
        _ => Vec::new(),
    };
    named
        .into_iter()
        .filter_map(|(user, at)| Some((OwnedUserId::try_from(user).ok()?, at)))
        .collect()
}

#[cfg(test)]
mod tests {
    use dirac_protocol::ErrorCode;
    use matrix_sdk::RoomMemberships;

    use super::*;

    fn user(n: usize) -> OwnedUserId {
        OwnedUserId::try_from(format!("@u{n}:example.org")).unwrap()
    }

    fn state(presence: PresenceState) -> Outcome {
        Outcome::Known(Known {
            presence,
            status_msg: None,
            currently_active: false,
            // A real answer says when: a bare `offline` says nothing.
            last_active_ts: Some(1),
            checked_ts: 0,
            last_active_is_theirs: true,
        })
    }

    /// A list open for a while already: nothing waits for it to settle.
    fn demand(schedule: &mut Schedule, shown: Vec<OwnedUserId>, roster: Vec<OwnedUserId>) -> u64 {
        let id = schedule.open(shown, roster, Instant::now());
        for (_, demand) in &mut schedule.demands {
            demand.since -= LIST_SETTLES;
        }
        id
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
        most_of(&times, span)
    }

    fn is_recheck(kind: Kind) -> bool {
        !matches!(kind, Kind::Fill | Kind::FillListed | Kind::Opened)
    }

    /// The most checks of users asked about before, of every kind, in any
    /// span of `span`.
    fn most_rechecks(sent: &[(Duration, OwnedUserId, Kind)], span: Duration) -> usize {
        let times: Vec<Duration> = sent
            .iter()
            .filter(|s| is_recheck(s.2))
            .map(|s| s.0)
            .collect();
        most_of(&times, span)
    }

    /// Whether rechecks keep to [`RECHECK`]: six a minute, ten seconds apart.
    fn keeps_to_recheck(sent: &[(Duration, OwnedUserId, Kind)]) {
        assert!(most_rechecks(sent, RECHECK.per) <= RECHECK.max, "{sent:?}");
        let times: Vec<Duration> = sent
            .iter()
            .filter(|s| is_recheck(s.2))
            .map(|s| s.0)
            .collect();
        assert!(
            times.windows(2).all(|w| w[1] - w[0] >= RECHECK.gap),
            "{times:?}"
        );
        // And those made for an old answer alone to `ROUTINE`.
        let old: Vec<Duration> = sent
            .iter()
            .filter(|s| matches!(s.2, Kind::Shown | Kind::Listed))
            .map(|s| s.0)
            .collect();
        assert!(most_of(&old, ROUTINE.per) <= ROUTINE.max, "{old:?}");
    }

    /// Runs the schedule from `from` until its next check, and sends it.
    fn next_check(schedule: &mut Schedule, from: Instant) -> (Instant, OwnedUserId, Kind) {
        let mut now = from;
        loop {
            match schedule.next(now, OwnView::default()) {
                Next::Check(user, kind) => {
                    schedule.sent(&user, kind, now);
                    return (now, user, kind);
                }
                Next::Until(at) => now = at.max(now + Duration::from_millis(1)),
                other => panic!("{other:?}"),
            }
        }
    }

    /// The most checks of any kind in any span of `span`.
    fn most_in_all(sent: &[(Duration, OwnedUserId, Kind)], span: Duration) -> usize {
        let times: Vec<Duration> = sent.iter().map(|s| s.0).collect();
        most_of(&times, span)
    }

    fn most_of(times: &[Duration], span: Duration) -> usize {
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
        let start = Instant::now();
        schedule.open(shown.clone(), roster, start);
        let sent = run(&mut schedule, start, Duration::from_secs(20 * 60), |_| {
            state(PresenceState::Offline)
        });
        let fills: Vec<_> = sent
            .iter()
            .filter(|s| matches!(s.2, Kind::Fill | Kind::FillListed))
            .collect();
        assert_eq!(fills.len(), 300, "every member is asked about once");
        let first: Vec<_> = fills[..10].iter().map(|s| s.1.clone()).collect();
        assert_eq!(first, shown, "the users shown come first");
        assert!(most_in_all(&sent, Duration::from_secs(1)) <= FILL.max);
        let gaps = sent.windows(2).map(|w| w[1].0 - w[0].0);
        assert!(gaps.min().unwrap() >= FILL.gap);
        // The rows in view one a second, once they stayed in view; the
        // others one in three, once the list stayed open: 290 in a quarter
        // of an hour, with the rows in view asked about again beside it.
        assert!(fills[0].0 >= SHOWN_SETTLES, "{:?}", fills[0].0);
        assert!(fills[9].0 <= SHOWN_SETTLES + Duration::from_secs(10));
        assert!(fills[10].0 >= LIST_SETTLES, "{:?}", fills[10].0);
        let out_of_view = fills[10..].windows(2).map(|w| w[1].0 - w[0].0);
        assert!(out_of_view.min().unwrap() >= FILL_LISTED.gap);
        assert!(
            fills.last().unwrap().0 <= Duration::from_secs(15 * 60),
            "{:?}",
            fills.last().unwrap().0
        );
        keeps_to_recheck(&sent);
        let shown_rechecks = sent
            .iter()
            .filter(|s| s.2 == Kind::Shown && s.1 == user(295))
            .count();
        assert!(shown_rechecks >= 1, "{shown_rechecks}");
    }

    #[test]
    fn rechecks_keep_to_one_a_minute_rows_in_view_first() {
        let mut schedule = Schedule::default();
        let roster: Vec<_> = (0..60).map(user).collect();
        let shown: Vec<_> = (0..40).map(user).collect();
        demand(&mut schedule, shown, roster);
        // Even users are online. Forty rows in view are due more often than
        // one a minute allows: they take every recheck, each waiting about
        // as long as the others for how often it is due, and the members
        // out of view wait.
        let answer = |u: &UserId| {
            state(if number(u).is_multiple_of(2) {
                PresenceState::Online
            } else {
                PresenceState::Offline
            })
        };
        let start = Instant::now();
        let span = Duration::from_secs(80 * 60);
        let sent = run(&mut schedule, start, span, answer);
        keeps_to_recheck(&sent);
        assert!(most_in_all(&sent, Duration::from_secs(1)) <= FILL.max);
        let rechecks = sent.iter().filter(|s| is_recheck(s.2)).count();
        // One a minute once the rows are first due again.
        assert!((70..=80).contains(&rechecks), "{rechecks}");
        let count = |n: usize| sent.iter().filter(|s| number(&s.1) == n).count();
        let counts: Vec<usize> = (0..40).map(count).collect();
        // A row in view online is asked about more often than one offline,
        // and every row at least once again after its first look.
        let online: usize = counts.iter().step_by(2).sum();
        let offline: usize = counts.iter().skip(1).step_by(2).sum();
        assert!(online > offline, "{counts:?}");
        assert!(counts.iter().all(|c| *c >= 1), "{counts:?}");
        assert!(counts.iter().step_by(2).all(|c| *c >= 2), "{counts:?}");
        for n in 40..60 {
            assert_eq!(count(n), 1, "member {n}");
        }
    }

    #[test]
    fn a_direct_message_goes_first_within_six_a_minute() {
        let mut schedule = Schedule::default();
        // A room of a hundred, five rows in view, and the person of a
        // direct message beside it, everyone online.
        demand(
            &mut schedule,
            (0..5).map(user).collect(),
            (0..100).map(user).collect(),
        );
        demand(&mut schedule, vec![user(500)], vec![]);
        let start = Instant::now();
        let span = Duration::from_secs(30 * 60);
        let sent = run(&mut schedule, start, span, |_| state(PresenceState::Online));
        keeps_to_recheck(&sent);
        let asked = |n: usize| -> Vec<Duration> {
            sent.iter()
                .filter(|s| number(&s.1) == n)
                .map(|s| s.0)
                .collect()
        };
        // The person of the direct message: after `DUE_PROFILE`, then half
        // as often each time, down to every `MOST_PROFILE`.
        let dm = asked(500);
        assert!(dm[1] - dm[0] <= DUE_PROFILE + RECHECK.gap, "{dm:?}");
        assert!(
            dm.windows(2)
                .all(|w| w[1] - w[0] <= MOST_PROFILE + RECHECK.gap),
            "{dm:?}"
        );
        assert!((8..=11).contains(&dm.len()), "{dm:?}");
        // The rows in view each still asked about again, never longer apart
        // than `MOST_SHOWN`.
        for n in 0..5 {
            let rows = asked(n);
            assert!(
                rows.windows(2)
                    .all(|w| w[1] - w[0] <= MOST_SHOWN + ROUTINE.per),
                "row {n}: {rows:?}"
            );
            assert!(rows.len() >= 3, "row {n}: {rows:?}");
        }
        let rechecks = sent.iter().filter(|s| is_recheck(s.2)).count();
        assert!(rechecks <= 30 + dm.len(), "{rechecks}");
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
        let sent = run(&mut schedule, start, Duration::from_secs(20 * 60), answer);
        let later = start + sent.last().unwrap().0 + Duration::from_millis(1);
        // The profile of the member out of view answered for longest ago.
        let target = (20..300)
            .map(user)
            .min_by_key(|u| schedule.entries[u].answered)
            .unwrap();
        schedule.open(vec![target.clone()], vec![], later);
        let sent = run(&mut schedule, later, Duration::from_secs(60), answer);
        // First of every check, at once, out of the allowance of first
        // looks.
        let first = sent.first().expect("something is checked");
        assert_eq!(first.1, target);
        assert_eq!(first.2, Kind::Opened);
        assert!(first.0 <= FILL.gap, "{:?}", first.0);
        // Counted with first looks: the rechecks keep to their pace.
        keeps_to_recheck(&sent);
        // Opened again at once, it does not go first again.
        let again = later + first.0 + Duration::from_secs(5);
        schedule.open(vec![target.clone()], vec![], again);
        assert!(!schedule.entries[&target].nudged);
    }

    #[test]
    fn an_idle_member_active_in_the_room_goes_first() {
        let mut schedule = Schedule::default();
        let roster: Vec<_> = (0..300).map(user).collect();
        demand(&mut schedule, (0..20).map(user).collect(), roster);
        let online = std::cell::RefCell::new(HashSet::new());
        let answer = |u: &UserId| {
            state(if number(u) < 20 || online.borrow().contains(&number(u)) {
                PresenceState::Online
            } else {
                PresenceState::Unavailable
            })
        };
        let start = Instant::now();
        let sent = run(&mut schedule, start, Duration::from_secs(20 * 60), answer);
        let at = start + sent.last().unwrap().0 + Duration::from_millis(1);
        // Member 200, out of view and last seen idle, writes: idle is what
        // the homeserver has of them, so it is asked.
        online.borrow_mut().insert(200);
        assert!(schedule.nudge([user(200)], at));
        // One known to be online says nothing new by it.
        assert!(!schedule.nudge([user(3)], at + Duration::from_secs(60)));
        let sent = run(&mut schedule, at, Duration::from_secs(60), answer);
        let first = sent.first().expect("something is checked");
        // First of every check, within one gap of the pace.
        assert_eq!(first.1, user(200));
        assert!(first.0 <= RECHECK.gap, "{:?}", first.0);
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

    /// Who does something shows online by that, so nobody is asked about
    /// them until just before that is over, whatever the homeserver last
    /// said of them, or nothing.
    #[test]
    fn someone_active_is_not_asked_about_until_that_is_nearly_over() {
        for known in [
            None,
            Some(PresenceState::Offline),
            Some(PresenceState::Online),
        ] {
            let mut schedule = Schedule::default();
            let start = Instant::now();
            let alice = user(1);
            if let Some(known) = known {
                schedule.answered(&alice, state(known), start);
                schedule.entries.get_mut(&alice).unwrap().attempted = Some(start);
            }
            schedule.open(vec![], (0..5).map(user).collect(), start);
            schedule.open((1..5).map(user).collect(), vec![], start);
            // She writes every quarter of a minute for ten minutes.
            let mut asked = Vec::new();
            let ten_minutes = Duration::from_secs(10 * 60);
            for n in 0..40u32 {
                let at = start + Duration::from_secs(15) * n;
                schedule.count_active(&alice, now_ms(), at);
                schedule.nudge([alice.clone()], at);
                asked.extend(
                    run(&mut schedule, at, Duration::from_secs(15), |_| {
                        state(PresenceState::Offline)
                    })
                    .into_iter()
                    .filter(|s| s.1 == alice),
                );
                let shown = schedule.shown(&alice, at).unwrap();
                assert_eq!(shown.presence, PresenceState::Online);
            }
            assert!(asked.is_empty(), "{known:?}: {asked:?}");
            // Then nothing more: once, in time for what shows afterwards.
            let last = start + ten_minutes - Duration::from_secs(15);
            let over = last + ACTIVE_FOR;
            let after = run(
                &mut schedule,
                start + ten_minutes,
                Duration::from_secs(5 * 60),
                |_| state(PresenceState::Online),
            );
            let asked: Vec<_> = after.iter().filter(|s| s.1 == alice).collect();
            if known == Some(PresenceState::Online) {
                // Due by the age of her answer: no sooner either.
                assert!(asked.len() <= 2, "{asked:?}");
                assert!(
                    asked
                        .iter()
                        .all(|s| start + ten_minutes + s.0 >= over - LAPSE_LOOK)
                );
                continue;
            }
            assert_eq!(asked.len(), 1, "{known:?}: {asked:?}");
            let at = start + ten_minutes + asked[0].0;
            assert!(at >= over - LAPSE_LOOK && at <= over, "{:?}", over - at);
            let shown = schedule.shown(&alice, over).unwrap();
            assert_eq!(shown.presence, PresenceState::Online);
        }
    }

    /// The earliest time there is: in a browser the clock starts with the
    /// worker, elsewhere far back.
    fn clock_start() -> Instant {
        let now = Instant::now();
        let (mut back, mut step) = (Duration::ZERO, Duration::from_secs(1 << 63));
        while !step.is_zero() {
            if let Some(more) = back.checked_add(step)
                && now.checked_sub(more).is_some()
            {
                back = more;
            }
            step /= 2;
        }
        now.checked_sub(back).unwrap()
    }

    /// The clock has only just started, and who did something did it almost
    /// [`ACTIVE_FOR`] ago: the time to ask about them lies before the clock's
    /// start. They are asked about at once, and once.
    #[test]
    fn someone_active_before_the_clock_started_is_asked_about_once() {
        let others = || (2..8).map(user);
        for (known, in_view) in [
            (None, true),
            (None, false),
            (Some(PresenceState::Offline), true),
            (Some(PresenceState::Offline), false),
        ] {
            let start = clock_start();
            assert!(start.checked_sub(Duration::from_secs(1)).is_none());
            let now = start + Duration::from_secs(1);
            let mut schedule = Schedule::default();
            let alice = user(1);
            if let Some(known) = known {
                schedule.answered(&alice, state(known), start);
            }
            // Not alone in the list: that would be her profile, which is asked
            // about whatever she did.
            let list = std::iter::once(alice.clone()).chain(others()).collect();
            if in_view {
                schedule.open(list, vec![], now);
            } else {
                schedule.open(vec![], list, now);
            }
            let wrote = now_ms() - (ACTIVE_FOR - Duration::from_secs(10)).as_millis() as u64;
            schedule.seen_active([(alice.clone(), wrote)], false, now);
            let asked = run(&mut schedule, now, Duration::from_secs(9), |_| {
                state(PresenceState::Offline)
            });
            let times = asked.iter().filter(|s| s.1 == alice).count();
            assert_eq!(times, 1, "{known:?}, {in_view}: {asked:?}");
        }
    }

    /// While the syncs are refused or not answered, nobody is asked about.
    #[test]
    fn nobody_is_asked_about_while_the_syncs_are_refused() {
        let mut schedule = Schedule::default();
        demand(&mut schedule, (0..20).map(user).collect(), vec![]);
        demand(&mut schedule, vec![user(30)], vec![]);
        let trouble = OwnView {
            trouble: true,
            ..Default::default()
        };
        let mut now = Instant::now();
        let end = now + Duration::from_secs(7 * 60);
        while now < end {
            match schedule.next(now, trouble) {
                Next::Until(at) => now = at.max(now + Duration::from_millis(1)),
                other => panic!("{other:?}"),
            }
        }
        // Answered again: at once.
        assert_eq!(
            schedule.next(now, OwnView::default()),
            Next::Check(user(30), Kind::Fill)
        );
    }

    /// A room passed on the way to another costs nothing, and one left soon
    /// only its rows in view.
    #[test]
    fn a_list_open_for_a_moment_costs_little() {
        let answer = |_: &UserId| state(PresenceState::Online);
        for (open_for, most) in [(1, 0), (4, 3), (9, 8)] {
            let mut schedule = Schedule::default();
            schedule.open(
                (0..15).map(user).collect(),
                (0..200).map(user).collect(),
                Instant::now(),
            );
            let sent = run(
                &mut schedule,
                Instant::now(),
                Duration::from_secs(open_for),
                answer,
            );
            assert!(sent.len() <= most, "{open_for} s: {sent:?}");
            assert!(sent.iter().all(|s| number(&s.1) < 15), "{sent:?}");
        }
    }

    #[test]
    fn someone_whose_answers_stay_the_same_is_asked_about_ever_less() {
        let mut schedule = Schedule::default();
        let alice = user(1);
        demand(&mut schedule, vec![alice.clone()], vec![]);
        let start = Instant::now();
        let hour = Duration::from_secs(60 * 60);
        let online = run(&mut schedule, start, hour, |_| state(PresenceState::Online));
        assert!((14..=16).contains(&online.len()), "{online:?}");
        // She goes: found within `MOST_PROFILE`, and looked at closely again
        // from then on.
        let later = start + hour;
        let gone = run(&mut schedule, later, Duration::from_secs(400), |_| {
            state(PresenceState::Offline)
        });
        assert!(gone[0].0 <= MOST_PROFILE, "{gone:?}");
        assert!(gone[1].0 - gone[0].0 <= DUE_GONE + RECHECK.gap, "{gone:?}");
    }

    /// Whoever drops out of a direct message for a moment (their computer
    /// slept, their homeserver refused them) does nothing on their return
    /// that anyone is told of: they are asked about closely until then, and
    /// ever less only once they stay away.
    #[test]
    fn someone_gone_for_a_moment_is_found_back_soon() {
        let second = Duration::from_secs(1);
        let mut most = 0;
        for left_after in (0..120).step_by(7) {
            for gone_for in (10..=120).step_by(8) {
                let mut schedule = Schedule::default();
                demand(&mut schedule, vec![user(1)], vec![]);
                let start = Instant::now();
                let left = start + Duration::from_secs(600 + left_after);
                let back = left + second * gone_for;
                let mut now = start;
                let mut shown_back = None;
                while now < back + Duration::from_secs(300) {
                    if let Next::Check(user, kind) = schedule.next(now, OwnView::default()) {
                        schedule.sent(&user, kind, now);
                        let there = now < left || now >= back;
                        let answer = state(if there {
                            PresenceState::Online
                        } else {
                            PresenceState::Offline
                        });
                        schedule.answered(&user, answer, now);
                    }
                    let shown = schedule.shown(&user(1), now).map(|s| s.presence);
                    if now >= back && shown == Some(PresenceState::Online) {
                        shown_back = Some(now - back);
                        break;
                    }
                    now += second;
                }
                // Never under "Offline" for longer than they were away.
                assert!(
                    shown_back.is_some_and(|after| after <= DUE_GONE.max(second * gone_for)),
                    "left after {left_after} s for {gone_for} s: {shown_back:?}"
                );
            }
            // Who stays away costs five looks in the first ten minutes.
            let mut schedule = Schedule::default();
            demand(&mut schedule, vec![user(1)], vec![]);
            let start = Instant::now();
            let left = Duration::from_secs(600 + left_after);
            run(&mut schedule, start, left, |_| state(PresenceState::Online));
            let gone = run(
                &mut schedule,
                start + left,
                Duration::from_secs(900),
                |_| state(PresenceState::Offline),
            );
            let looks = gone
                .iter()
                .filter(|s| s.0 > gone[0].0 && s.0 <= gone[0].0 + Duration::from_secs(600));
            most = looks.count().max(most);
        }
        assert_eq!(most, 5);
    }

    #[test]
    fn someone_the_homeserver_keeps_idle_costs_ever_less_as_they_write() {
        let mut schedule = Schedule::default();
        demand(&mut schedule, vec![], (0..5).map(user).collect());
        let start = Instant::now();
        run(&mut schedule, start, Duration::from_secs(60), |_| {
            state(PresenceState::Unavailable)
        });
        // Member 1 writes every quarter of a minute for ten minutes.
        let mut asked = Vec::new();
        for n in 0..40u32 {
            let at = start + Duration::from_secs(60) + Duration::from_secs(15) * n;
            schedule.nudge([user(1)], at);
            asked.extend(
                run(&mut schedule, at, Duration::from_secs(15), |_| {
                    state(PresenceState::Unavailable)
                })
                .into_iter()
                .filter(|s| s.1 == user(1)),
            );
        }
        // At once, then after 20 s, 40 s, 80 s and so on.
        assert!((4..=7).contains(&asked.len()), "{asked:?}");
        // Found online for it, the next deed after they went counts at once.
        let entry = schedule.entries.get_mut(&user(1)).unwrap();
        assert!(entry.vain >= 3);
        schedule.answered(&user(1), state(PresenceState::Online), start);
        assert_eq!(schedule.entries[&user(1)].vain, 0);
    }

    #[test]
    fn no_old_answer_is_asked_for_while_nobody_is_there() {
        let mut schedule = Schedule::default();
        demand(&mut schedule, (0..5).map(user).collect(), vec![]);
        demand(&mut schedule, vec![user(9)], vec![]);
        let start = Instant::now();
        run(&mut schedule, start, Duration::from_secs(20), |_| {
            state(PresenceState::Offline)
        });
        let away = OwnView {
            away: true,
            ..Default::default()
        };
        let later = start + Duration::from_secs(60 * 60);
        assert_eq!(schedule.next(later, away), Next::Idle);
        // What someone idle does still brings a look at them.
        schedule.entries.get_mut(&user(2)).unwrap().known = Some(Known {
            presence: PresenceState::Unavailable,
            ..nothing_known()
        });
        assert!(schedule.nudge([user(2)], later));
        assert_eq!(
            schedule.next(later, away),
            Next::Check(user(2), Kind::Recheck)
        );
        // Back: the person of the direct message at once.
        assert_eq!(
            schedule.next(later, OwnView::default()),
            Next::Check(user(9), Kind::Recheck)
        );
        // Nor is a member out of view never asked about; one in view is.
        let mut schedule = Schedule::default();
        demand(&mut schedule, vec![], vec![user(7)]);
        assert_eq!(schedule.next(later, away), Next::Idle);
        demand(&mut schedule, (10..15).map(user).collect(), vec![]);
        assert_eq!(
            schedule.next(later, away),
            Next::Check(user(10), Kind::Fill)
        );
        // What someone out of view did is not looked at either.
        schedule.count_active(&user(7), now_ms(), later);
        let lapses = later + ACTIVE_FOR - Duration::from_secs(1);
        assert_eq!(
            schedule.next(lapses, away),
            Next::Check(user(10), Kind::Fill)
        );
        // Input counts for `IN_FRONT_FOR`.
        let mut own = Own::default();
        assert!(own.view(false, start).away);
        own.last_input = Some(start);
        assert!(!own.view(false, start + Duration::from_secs(120)).away);
        assert!(own.view(false, start + IN_FRONT_FOR).away);
    }

    #[test]
    fn a_member_active_during_a_long_first_sweep_is_rechecked_beside_it() {
        let mut schedule = Schedule::default();
        // Member 5 was answered for before, idle.
        let before = demand(&mut schedule, vec![user(5)], vec![]);
        let start = Instant::now();
        run(&mut schedule, start, Duration::from_secs(1), |_| {
            state(PresenceState::Unavailable)
        });
        schedule.demands.retain(|(id, _)| *id != before);
        // A list of 300 opens half a minute later, before member 5 is due
        // again: a sweep of a quarter of an hour. Member 5 writes while it is
        // under way.
        let opened = start + Duration::from_secs(30);
        demand(&mut schedule, vec![], (0..300).map(user).collect());
        let early = run(&mut schedule, opened, Duration::from_secs(20), |_| {
            state(PresenceState::Offline)
        });
        let wrote = opened + Duration::from_secs(20);
        assert!(schedule.nudge([user(5)], wrote));
        let sent = run(&mut schedule, wrote, Duration::from_secs(16 * 60), |u| {
            state(if *u == user(5) {
                PresenceState::Online
            } else {
                PresenceState::Offline
            })
        });
        let fills: Vec<_> = sent.iter().filter(|s| s.2 == Kind::FillListed).collect();
        let recheck = sent
            .iter()
            .find(|s| s.1 == user(5))
            .expect("member 5 is rechecked");
        assert_eq!(recheck.2, Kind::Recheck);
        assert!(recheck.0 <= FILL.gap, "{:?}", recheck.0);
        assert!(
            recheck.0 < fills[fills.len() / 2].0,
            "long before the sweep ends"
        );
        // The sweep goes on beside it, at its pace, and reaches everyone
        // else.
        assert_eq!(early.len() + fills.len(), 299);
        assert!(most_in_any(&sent, Kind::FillListed, FILL_LISTED.per) <= FILL_LISTED.max);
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
            // Everyone answered for.
            run(&mut schedule, start, Duration::from_secs(40), |_| {
                state(PresenceState::Online)
            });
            assert!(schedule.entries.values().all(|e| !e.stale));
            // The homeserver stops answering: the answers stay, current,
            // for a while, then none of them is.
            let down = start + Duration::from_secs(40);
            let failing = |_: &UserId| match &*failure.borrow() {
                Some(Outcome::Limited(pause)) => Outcome::Limited(*pause),
                _ => Outcome::Failed,
            };
            run(&mut schedule, down, Duration::from_secs(60), failing);
            assert!(schedule.entries.values().any(|e| !e.stale));
            assert!(schedule.pending.is_empty());
            // The first check fails once an answer is due again (`DUE_SHOWN`),
            // and the outage counts from it (noticed after a limit's pause).
            run(
                &mut schedule,
                down + Duration::from_secs(60),
                DUE_SHOWN + OUTAGE + Duration::from_secs(600),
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
            let back = down + Duration::from_secs(40 * 60);
            run(&mut schedule, back, Duration::from_secs(60), |_| {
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
        run(&mut schedule, start, Duration::from_secs(3 * 60), |_| {
            state(PresenceState::Offline)
        });
        schedule.demands.retain(|(id, _)| *id != first);
        // The list opens again later than an offline member is due again:
        // everyone is overdue, and asked about again once each at the pace
        // of rechecks, still shown meanwhile.
        let later = start + DUE_LISTED_OFFLINE + Duration::from_secs(4 * 60);
        schedule.open(vec![], roster, later);
        assert!(schedule.entries[&user(7)].known.is_some());
        let sent = run(&mut schedule, later, Duration::from_secs(50 * 60), |_| {
            state(PresenceState::Offline)
        });
        assert!(sent.iter().all(|s| s.2 == Kind::Listed), "{sent:?}");
        let users: HashSet<_> = sent.iter().map(|s| s.1.clone()).collect();
        assert_eq!((sent.len(), users.len()), (50, 50), "{sent:?}");
        keeps_to_recheck(&sent);
    }

    /// Back after an absence, the rows in view with answers older than ten
    /// minutes are asked about once each, before the other old answers, at
    /// six a minute; and never more than that with everything else that is
    /// asked about again.
    #[test]
    fn rows_that_grew_old_during_an_absence_catch_up_at_six_a_minute() {
        let away = OwnView {
            away: true,
            ..Default::default()
        };
        let background = OwnView {
            background: true,
            ..Default::default()
        };
        // Away from the window, with the app in the background, and with the
        // list closed, as on a hidden page.
        for absence in [Some(away), Some(background), None] {
            let mut schedule = Schedule::default();
            let rows: Vec<_> = (0..20).map(user).collect();
            let roster: Vec<_> = (0..60).map(user).collect();
            let first = demand(&mut schedule, rows.clone(), roster.clone());
            demand(&mut schedule, vec![user(100)], vec![]);
            let answer = |_: &UserId| state(PresenceState::Online);
            let start = Instant::now();
            run(&mut schedule, start, Duration::from_secs(5 * 60), answer);

            let gone = start + Duration::from_secs(5 * 60);
            let back = gone + Duration::from_secs(60 * 60);
            match absence {
                Some(view) => {
                    assert_eq!(schedule.next(gone, view), Next::Idle);
                    assert_eq!(schedule.next(back, view), Next::Idle);
                }
                None => {
                    let demands = std::mem::take(&mut schedule.demands);
                    assert_eq!(schedule.next(gone, OwnView::default()), Next::Idle);
                    schedule.demands = demands;
                    assert!(schedule.demands.iter().any(|(id, _)| *id == first));
                }
            }
            // Someone out of view writes as the user comes back.
            assert!(!schedule.nudge([user(40)], back), "online already");
            schedule
                .entries
                .get_mut(&user(40))
                .unwrap()
                .known
                .as_mut()
                .unwrap()
                .presence = PresenceState::Unavailable;
            assert!(schedule.nudge([user(40)], back));

            let sent = run(&mut schedule, back, Duration::from_secs(30 * 60), answer);
            keeps_to_recheck(&sent);
            assert_eq!(most_rechecks(&sent, RECHECK.per), RECHECK.max);
            let caught_up: Vec<_> = sent.iter().filter(|s| s.2 == Kind::Returned).collect();
            let users: HashSet<_> = caught_up.iter().map(|s| s.1.clone()).collect();
            assert_eq!(caught_up.len(), 20, "once each: {caught_up:?}");
            assert_eq!(users, rows.iter().cloned().collect());
            let last = caught_up.last().unwrap().0;
            assert!(last <= Duration::from_secs(4 * 60), "{last:?}");
            // Nobody else goes before them but the person of the direct
            // message.
            for (_, user, kind) in sent.iter().filter(|s| s.0 < last) {
                assert!(
                    *kind == Kind::Returned || number(user) == 100,
                    "{user} {kind:?}"
                );
            }
        }
    }

    /// Old answers alone are no absence, nor is a short one.
    #[test]
    fn only_an_absence_lets_old_rows_catch_up() {
        let mut schedule = Schedule::default();
        let rows: Vec<_> = (0..60).map(user).collect();
        demand(&mut schedule, rows, vec![]);
        let answer = |_: &UserId| state(PresenceState::Online);
        let start = Instant::now();
        let hour = Duration::from_secs(60 * 60);
        // More rows than two a minute keep younger than ten minutes.
        let sent = run(&mut schedule, start, hour, answer);
        assert_eq!(most_in_any(&sent, Kind::Returned, hour), 0);
        let demands = std::mem::take(&mut schedule.demands);
        assert_eq!(schedule.next(start + hour, OwnView::default()), Next::Idle);
        schedule.demands = demands;
        let back = start + hour + IN_FRONT_FOR - Duration::from_secs(1);
        let sent = run(&mut schedule, back, hour, answer);
        assert_eq!(most_in_any(&sent, Kind::Returned, hour), 0);
        keeps_to_recheck(&sent);
    }

    /// While the homeserver refuses requests, coming back asks nothing.
    #[test]
    fn a_limit_holds_the_rows_that_grew_old_too() {
        let mut schedule = Schedule::default();
        demand(&mut schedule, (0..20).map(user).collect(), vec![]);
        let answer = |_: &UserId| state(PresenceState::Online);
        let start = Instant::now();
        run(&mut schedule, start, Duration::from_secs(60), answer);
        let away = OwnView {
            away: true,
            ..Default::default()
        };
        let back = start + Duration::from_secs(60 * 60);
        assert_eq!(schedule.next(back, away), Next::Idle);
        let until = back + Duration::from_secs(60);
        schedule.limited(until, back);
        assert_eq!(schedule.next(back, OwnView::default()), Next::Until(until));
        let (at, _, kind) = next_check(&mut schedule, back);
        assert!(at >= until);
        assert_eq!(kind, Kind::Returned);
    }

    #[test]
    fn typing_and_receipts_name_who_is_active() {
        let typing = r#"{"type":"m.typing","content":{"user_ids":["@a:x.org","@b:x.org"]}}"#;
        let receipt = r#"{"type":"m.receipt","content":{"$e":{"m.read":{"@c:x.org":{"ts":1}},"m.read.private":{"@d:x.org":{}}}}}"#;
        let other = r#"{"type":"m.other","content":{"user_ids":["@e:x.org"]}}"#;
        let names = |json| -> Vec<String> {
            ephemeral_users(json, 7)
                .into_iter()
                .map(|(user, at)| format!("{user} {at}"))
                .collect()
        };
        assert_eq!(names(typing), ["@a:x.org 7", "@b:x.org 7"]);
        let mut read = names(receipt);
        read.sort();
        assert_eq!(read, ["@c:x.org 1", "@d:x.org 0"]);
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
        let second = match schedule.next(start + FILL_LISTED.gap, OwnView::default()) {
            Next::Check(user, kind) => {
                schedule.sent(&user, kind, start + FILL_LISTED.gap);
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
        assert!(schedule.limited_at(start).unwrap() >= start + Duration::from_secs(3599));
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
        let later = start + DUE_PROFILE;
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
        // is asked again within seconds, as soon as the pace allows.
        let later = start + DUE_PROFILE;
        assert_eq!(
            schedule.next(later, OwnView::default()),
            Next::Check(alice.clone(), Kind::Recheck)
        );
        schedule.sent(&alice, Kind::Recheck, later);
        assert!(schedule.answered(&alice, not_found(), later).is_none());
        let (again, asked, kind) = next_check(&mut schedule, later);
        assert_eq!((asked, kind), (alice.clone(), Kind::Recheck));
        assert!(again >= later + NOT_FOUND_RETRY.mul_f64(0.79), "{again:?}");
        assert!(
            again <= later + RECHECK.gap.max(NOT_FOUND_RETRY.mul_f64(1.21)),
            "{again:?}"
        );
        let shown = schedule
            .answered(&alice, state(PresenceState::Unavailable), again)
            .unwrap();
        assert_eq!(shown.presence, PresenceState::Unavailable);
        assert!(!shown.stale);

        // A 404 that persists is nothing known after a few tries, a
        // bounded number, and she is then due as anyone unknown.
        let mut now = again + DUE_PROFILE;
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
            now <= again + DUE_PROFILE + Duration::from_secs(60),
            "{:?}",
            now - again
        );
        match schedule.next(now, OwnView::default()) {
            Next::Until(at) => assert_eq!(at, now + DUE_PROFILE),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_404_about_someone_never_known_is_nothing_known_at_once() {
        let mut schedule = Schedule::default();
        let start = Instant::now();
        let alice = user(1);
        demand(&mut schedule, vec![alice.clone()], vec![user(2)]);
        let span = DUE_LISTED_UNKNOWN + Duration::from_secs(60);
        let sent = run(&mut schedule, start, span, |_| not_found());
        // A 404 for someone who never had presence is Continuwuity's answer
        // for someone who never set any: nothing known at once, and asked
        // about again after `DUE_PROFILE` in a profile, then ever less, and
        // after `DUE_LISTED_UNKNOWN` while only listed.
        assert_eq!(
            sent.iter().filter(|s| s.1 == user(2)).count(),
            2,
            "{sent:?}"
        );
        let asked: Vec<_> = sent.iter().filter(|s| s.1 == alice).map(|s| s.0).collect();
        // After 30 s, 1, 2 and 4 minutes, then every five.
        assert_eq!(asked.len(), 9, "{asked:?}");
        assert!(
            asked.windows(2).all(|w| w[1] - w[0] >= DUE_PROFILE),
            "{asked:?}"
        );
        let shown = schedule.entries[&alice].known.clone().unwrap();
        assert_eq!(shown.presence, PresenceState::Unknown);
    }

    #[test]
    fn a_homeserver_found_without_presence_clears_what_was_shown() {
        let mut schedule = Schedule::default();
        demand(&mut schedule, vec![], (0..5).map(user).collect());
        run(
            &mut schedule,
            Instant::now(),
            Duration::from_secs(20),
            |u| {
                state(if number(u) < 3 {
                    PresenceState::Online
                } else {
                    PresenceState::Unknown
                })
            },
        );
        assert!(schedule.pending.is_empty());
        // Found out later (the account's own presence read back): every
        // badge shown from before goes.
        schedule.disable(Instant::now());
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
    fn checks_wait_for_the_own_read_back_then_go_on() {
        let mut schedule = Schedule::default();
        demand(&mut schedule, vec![user(1)], vec![]);
        let start = Instant::now();
        let hold = OwnView {
            probe: true,
            hold: true,
            ..Default::default()
        };
        match schedule.next(start, hold) {
            Next::Until(at) => assert!(at <= start + Duration::from_millis(250)),
            other => panic!("{other:?}"),
        }
        let told = OwnView {
            probe: true,
            ..Default::default()
        };
        assert_eq!(schedule.next(start, told), Next::Probe);
        let done = OwnView::default();
        assert_eq!(schedule.next(start, done), Next::Check(user(1), Kind::Fill));
    }

    #[test]
    fn the_own_state_is_online_while_in_use_and_idle_while_the_account_syncs() {
        let now = Instant::now();
        let mut own = Own {
            idle_after: Some(Duration::from_secs(600)),
            ..Own::default()
        };
        // No input yet, with a window or without (the tray, a server with
        // no tab): idle, never offline while the account syncs.
        assert_eq!(own.wanted(true, now), PresenceState::Unavailable);
        own.windows = 1;
        assert_eq!(own.wanted(true, now), PresenceState::Unavailable);
        // Input in a window: online for the idle time, then idle.
        own.last_input = Some(now);
        assert_eq!(own.wanted(true, now), PresenceState::Online);
        assert_eq!(own.idle_at(now), Some(now + Duration::from_secs(600)));
        let later = now + Duration::from_secs(599);
        assert_eq!(own.wanted(true, later), PresenceState::Online);
        let idle = now + Duration::from_secs(600);
        assert_eq!(own.wanted(true, idle), PresenceState::Unavailable);
        assert_eq!(own.idle_at(idle), None);
        // Nothing is told when the sync stops (the app quit, Android
        // pausing it in the background).
        assert_eq!(own.wanted(false, now), PresenceState::Offline);
        // Ten minutes unless the host says otherwise.
        assert_eq!(Own::default().idle_after(), Duration::from_secs(600));
    }

    #[test]
    fn the_own_beats_read_first_learn_then_keep_to_each_homeserver() {
        let now = Instant::now();
        let mut own = Own {
            windows: 1,
            ..Own::default()
        };
        // No window, or the sync stopped: nothing at all.
        assert_eq!(own_due(&own, PresenceState::Offline, now), None);
        // A window: the account's presence is read first, then the
        // homeserver found out.
        assert_eq!(
            own_due(&own, PresenceState::Online, now),
            Some((now, Beat::Read))
        );
        own.read_at = Some(now);
        assert_eq!(
            own_due(&own, PresenceState::Online, now),
            Some((now, Beat::Learn))
        );
        // Not answered plainly: asked again later, nothing written meanwhile.
        own.learn_at = Some(now + LEARN_AGAIN);
        assert_eq!(
            own_due(&own, PresenceState::Online, now),
            Some((now + LEARN_AGAIN, Beat::Learn))
        );
        // Tuwunel: nothing more, unless a state set by hand holds.
        own.teller = Some(Teller::Sync);
        assert_eq!(own_due(&own, PresenceState::Online, now), None);
        own.deferring = true;
        assert_eq!(
            own_due(&own, PresenceState::Online, now),
            Some((now + OWN_READ_UNSURE, Beat::Read))
        );
        // Continuwuity: a read, then a marker, before its five minutes end.
        own.deferring = false;
        own.teller = Some(Teller::Marker);
        assert_eq!(
            own_due(&own, PresenceState::Online, now),
            Some((now + MARKER_BEAT, Beat::Read))
        );
        // Synapse: a read, and a change after it, soon and then every beat,
        // online or idle.
        own.teller = Some(Teller::Change);
        assert_eq!(
            own_due(&own, PresenceState::Online, now),
            Some((now + IDLE_RETRY, Beat::Read))
        );
        own.told = Some((PresenceState::Online, now));
        assert_eq!(
            own_due(&own, PresenceState::Online, now),
            Some((now + OWN_BEAT, Beat::Read))
        );
        assert!(OWN_BEAT + BEAT_TAKES < DEVICE_KEPT);
        let later = now + OWN_BEAT;
        // The homeserver limits changes: none before it said.
        own.changes_after = Some(later + Duration::from_secs(9));
        assert_eq!(
            own_due(&own, PresenceState::Online, later),
            Some((later + Duration::from_secs(9), Beat::Read))
        );
        own.changes_after = None;
        // A state set by hand: no change, a read every half minute.
        own.deferring = true;
        assert_eq!(
            own_due(&own, PresenceState::Online, later),
            Some((now + OWN_READ_UNSURE, Beat::Read))
        );
        own.deferring = false;
        own.read_at = Some(later);
        own.told = Some((PresenceState::Unavailable, later));
        assert_eq!(
            own_due(&own, PresenceState::Unavailable, later),
            Some((later + OWN_BEAT, Beat::Read))
        );
        // Idle on Continuwuity: a read, and a change after it, at once,
        // then every twenty-five minutes, no marker.
        own.teller = Some(Teller::Marker);
        own.idle_again = None;
        assert_eq!(
            own_due(&own, PresenceState::Unavailable, later),
            Some((later + IDLE_RETRY, Beat::Read))
        );
        own.idle_again = Some(later + IDLE_TOLD_KEPT);
        assert_eq!(
            own_due(&own, PresenceState::Unavailable, later),
            Some((later + IDLE_TOLD_KEPT, Beat::Read))
        );
        // Input after a while without, a marker at once while Synapse still
        // has the device, else a read.
        own.teller = Some(Teller::Change);
        own.read_now = true;
        assert_eq!(
            own_due(&own, PresenceState::Online, later),
            Some((later, Beat::Marker))
        );
        let lapsed = later + DEVICE_KEPT;
        assert_eq!(
            own_due(&own, PresenceState::Online, lapsed),
            Some((lapsed, Beat::Read))
        );
        own.read_now = false;
        // Back from idle, a read at once on Continuwuity.
        own.told = Some((PresenceState::Unavailable, later));
        own.teller = Some(Teller::Marker);
        assert_eq!(
            own_due(&own, PresenceState::Online, later),
            Some((later, Beat::Read))
        );
        // Idle on Tuwunel: its sync says so; nothing else.
        own.teller = Some(Teller::Sync);
        assert_eq!(own_due(&own, PresenceState::Unavailable, later), None);
        assert_eq!(own_due(&own, PresenceState::Online, later), None);
    }

    #[test]
    fn only_a_state_the_spec_does_not_name_is_left_as_it_is() {
        assert!(set_by_hand(&SdkPresence::from("org.matrix.msc3026.busy")));
        // What a client nobody is at says, another Dirac of the account's
        // among them, holds nothing back.
        for state in [
            SdkPresence::Online,
            SdkPresence::Unavailable,
            SdkPresence::Offline,
        ] {
            assert!(!set_by_hand(&state));
        }
    }

    #[test]
    fn synapse_is_known_by_what_it_offers() {
        let offers = |json: &str| synapse_s_own(&serde_json::from_str(json).unwrap());
        assert!(offers(
            r#"{"versions":["v1.1"],"unstable_features":{"io.element.e2ee_forced.public":false}}"#
        ));
        assert!(!offers(
            r#"{"versions":["v1.1"],"unstable_features":{"org.matrix.e2e_cross_signing":true}}"#
        ));
        assert!(!offers(r#"{"versions":["v1.1"]}"#));
    }

    /// Someone's answer, last active at `last_active_ts`.
    fn said(presence: PresenceState, last_active_ts: Option<u64>) -> Outcome {
        Outcome::Known(Known {
            presence,
            status_msg: None,
            currently_active: false,
            last_active_ts,
            checked_ts: 0,
            last_active_is_theirs: true,
        })
    }

    fn state_shown(schedule: &Schedule, n: usize, now: Instant) -> Option<PresenceState> {
        schedule.shown(&user(n), now).map(|shown| shown.presence)
    }

    #[test]
    fn a_bare_offline_shows_nobody_as_gone() {
        let now = Instant::now();
        let mut schedule = Schedule::default();
        schedule.answered(&user(0), said(PresenceState::Offline, None), now);
        assert_eq!(state_shown(&schedule, 0, now), Some(PresenceState::Unknown));
        schedule.answered(&user(0), said(PresenceState::Offline, Some(5)), now);
        assert_eq!(state_shown(&schedule, 0, now), Some(PresenceState::Offline));
    }

    #[test]
    fn someone_who_just_did_something_is_there_for_a_while() {
        let now = Instant::now();
        let mut schedule = Schedule::default();
        schedule.answered(&user(0), said(PresenceState::Offline, Some(5)), now);
        // Long ago, as when a list catches up: nothing.
        let old = now_ms() - ACTIVE_FOR.as_millis() as u64 - 1000;
        assert!(
            schedule
                .seen_active([(user(0), old)], false, now)
                .is_empty()
        );
        let shown = schedule.seen_active([(user(0), now_ms()), (user(1), now_ms())], false, now);
        assert_eq!(shown.len(), 2);
        assert!(shown.iter().all(|s| s.presence == PresenceState::Online));
        // The homeserver goes on as before: still there.
        schedule.answered(&user(0), said(PresenceState::Offline, Some(5)), now);
        assert_eq!(state_shown(&schedule, 0, now), Some(PresenceState::Online));
        // More of the same changes nothing on screen.
        assert!(
            schedule
                .seen_active([(user(0), now_ms())], false, now)
                .is_empty()
        );
        // Nothing more: the homeserver's answer again, or nothing known.
        let later = now + ACTIVE_FOR + Duration::from_secs(1);
        assert_eq!(schedule.let_go(later), None);
        let gone: HashMap<_, _> = schedule
            .pending
            .drain(..)
            .map(|shown| (shown.user_id, shown.presence))
            .collect();
        assert_eq!(gone[user(0).as_str()], PresenceState::Offline);
        assert_eq!(gone[user(1).as_str()], PresenceState::Unknown);
    }

    #[test]
    fn someone_the_homeserver_saw_there_goes_when_it_says_so() {
        let now = Instant::now();
        let mut schedule = Schedule::default();
        schedule.seen_active([(user(0), now_ms())], false, now);
        schedule.answered(&user(0), said(PresenceState::Online, Some(5)), now);
        schedule.answered(&user(0), said(PresenceState::Offline, Some(5)), now);
        assert_eq!(state_shown(&schedule, 0, now), Some(PresenceState::Offline));
    }

    #[test]
    fn someone_who_wrote_and_then_went_is_gone() {
        let now = Instant::now();
        let wrote = now_ms() - 60_000;
        let mut schedule = Schedule::default();
        let offline = || said(PresenceState::Offline, Some(5));
        // They wrote, the homeserver had them there since, and the list
        // reads the room's events again before or after it says they went.
        assert_eq!(
            schedule
                .seen_active([(user(0), wrote)], false, now)
                .first()
                .map(|s| s.presence),
            Some(PresenceState::Online)
        );
        schedule.answered(&user(0), said(PresenceState::Unavailable, Some(5)), now);
        schedule.seen_active([(user(0), wrote)], true, now);
        schedule.answered(&user(0), offline(), now);
        assert_eq!(state_shown(&schedule, 0, now), Some(PresenceState::Offline));
        for history in [true, false] {
            assert!(
                schedule
                    .seen_active([(user(0), wrote)], history, now)
                    .is_empty()
            );
        }
        // An older message no sync brought tells nothing new either.
        assert!(
            schedule
                .seen_active([(user(0), wrote + 1)], true, now)
                .is_empty()
        );
        // A new one does.
        schedule.seen_active([(user(0), now_ms() + 1)], false, now);
        assert_eq!(state_shown(&schedule, 0, now), Some(PresenceState::Online));
    }

    #[test]
    fn someone_who_goes_right_after_writing_is_gone_once_asked_about() {
        let now = Instant::now();
        let second = Duration::from_secs(1);
        let mut schedule = Schedule::default();
        schedule.sent(&user(0), Kind::Fill, now);
        schedule.answered(&user(0), said(PresenceState::Online, Some(5)), now);
        // Asked before the message came: the answer may be older than it.
        schedule.sent(&user(0), Kind::Recheck, now + second);
        schedule.seen_active([(user(0), now_ms())], false, now + second * 2);
        let mut early = std::mem::take(&mut schedule);
        early.answered(
            &user(0),
            said(PresenceState::Offline, Some(5)),
            now + second * 3,
        );
        assert_eq!(
            state_shown(&early, 0, now + second * 3),
            Some(PresenceState::Online)
        );
        // Asked after it: they went.
        schedule.sent(&user(0), Kind::Fill, now);
        schedule.answered(&user(0), said(PresenceState::Online, Some(5)), now);
        schedule.seen_active([(user(0), now_ms())], false, now + second);
        schedule.sent(&user(0), Kind::Recheck, now + second * 2);
        schedule.answered(
            &user(0),
            said(PresenceState::Offline, Some(5)),
            now + second * 3,
        );
        assert_eq!(
            state_shown(&schedule, 0, now + second * 3),
            Some(PresenceState::Offline)
        );
    }

    #[test]
    fn someone_offline_whose_last_activity_moves_is_there() {
        let now = Instant::now();
        let then = now_ms();
        let mut schedule = Schedule::default();
        let offline = |at| said(PresenceState::Offline, Some(at));
        schedule.answered(&user(0), offline(then - 60_000), now);
        // Worked out a little apart each time: the same moment.
        schedule.answered(&user(0), offline(then - 59_000), now);
        assert_eq!(state_shown(&schedule, 0, now), Some(PresenceState::Offline));
        schedule.answered(&user(0), offline(then), now);
        assert_eq!(state_shown(&schedule, 0, now), Some(PresenceState::Online));
    }

    #[test]
    fn the_own_row_is_never_offline() {
        let now = Instant::now();
        let mut own = Own {
            idle_after: Some(Duration::from_secs(600)),
            ..Own::default()
        };
        assert_eq!(own.row(now), PresenceState::Unavailable);
        own.last_input = Some(now);
        assert_eq!(own.row(now), PresenceState::Online);
        let mut schedule = Schedule::default();
        // Before the homeserver answered, and whatever it answers.
        assert!(schedule.set_own(&user(0), own.row(now), now).is_some());
        for answer in [
            said(PresenceState::Offline, Some(5)),
            said(PresenceState::Offline, None),
            Outcome::Failed,
            Outcome::Disabled,
        ] {
            schedule.answered(&user(0), answer, now);
            assert_eq!(state_shown(&schedule, 0, now), Some(PresenceState::Online));
        }
        // Idle here, in use elsewhere.
        let mut schedule = Schedule::default();
        schedule.set_own(&user(0), PresenceState::Unavailable, now);
        schedule.answered(&user(0), said(PresenceState::Online, Some(5)), now);
        assert_eq!(state_shown(&schedule, 0, now), Some(PresenceState::Online));
        schedule.answered(&user(0), said(PresenceState::Offline, Some(5)), now);
        assert_eq!(
            state_shown(&schedule, 0, now),
            Some(PresenceState::Unavailable)
        );
    }

    #[test]
    fn only_what_someone_did_at_a_client_counts() {
        let message =
            r#"{"type":"m.room.encrypted","sender":"@a:x.org","origin_server_ts":5,"content":{}}"#;
        assert_eq!(
            deed(message).map(|(user, at)| (user.to_string(), at)),
            Some(("@a:x.org".to_owned(), 5))
        );
        let joined = r#"{"type":"m.room.member","sender":"@a:x.org","state_key":"@a:x.org","origin_server_ts":5,"content":{}}"#;
        assert_eq!(deed(joined), None);
        let topic = r#"{"type":"m.room.topic","sender":"@a:x.org","state_key":"","origin_server_ts":5,"content":{}}"#;
        assert_eq!(deed(topic), None);
    }

    #[test]
    fn a_homeserver_that_does_not_say_is_known_by_what_it_answers() {
        let answer = |json: &str| response_of(json.as_bytes()).unwrap();
        // Continuwuity after a marker, Tuwunel after its sync.
        assert!(conduit_like(&answer(
            r#"{"status_msg":"S1","currently_active":true,"presence":"online"}"#
        )));
        // Synapse: an online account has its last activity.
        assert!(!conduit_like(&answer(
            r#"{"presence":"online","last_active_ago":3,"currently_active":true}"#
        )));
        // Continuwuity online by another client's change: undecided.
        assert!(!conduit_like(&answer(
            r#"{"currently_active":false,"last_active_ago":10005,"presence":"online"}"#
        )));
        assert!(!conduit_like(&answer(r#"{"presence":"offline"}"#)));
        // Offline after a marker: Synapse, or Tuwunel by a sync that said so.
        let decided = |json: &str| after_marker(&answer(json));
        assert_eq!(
            decided(r#"{"presence":"offline","last_active_ago":1042}"#),
            Some(Teller::Change)
        );
        assert_eq!(
            decided(r#"{"currently_active":false,"last_active_ago":1005,"presence":"offline"}"#),
            Some(Teller::Sync)
        );
        assert_eq!(
            decided(r#"{"currently_active":true,"presence":"online"}"#),
            Some(Teller::Marker)
        );
        assert_eq!(
            decided(r#"{"presence":"online","last_active_ago":3,"currently_active":true}"#),
            None
        );
    }

    #[test]
    fn the_sync_says_online_or_idle_only_once_read_and_with_no_state_set_by_hand() {
        let mut own = Own {
            windows: 1,
            ..Own::default()
        };
        assert_eq!(own.for_sync(PresenceState::Online), PresenceState::Offline);
        own.read_at = Some(Instant::now());
        assert_eq!(own.for_sync(PresenceState::Online), PresenceState::Online);
        own.deferring = true;
        assert_eq!(own.for_sync(PresenceState::Online), PresenceState::Offline);
        own.deferring = false;
        assert_eq!(own.for_sync(PresenceState::Offline), PresenceState::Offline);
        // Idle too.
        assert_eq!(
            own.for_sync(PresenceState::Unavailable),
            PresenceState::Unavailable
        );
    }

    #[test]
    fn homeservers_are_known_by_the_name_they_give() {
        let answer = |json: &str, name| names(&serde_json::from_str(json).unwrap(), name);
        assert!(answer(r#"{"name":"Tuwunel","version":"2.1.0"}"#, "tuwunel"));
        assert!(!answer(
            r#"{"name":"continuwuity","version":"26.11.0"}"#,
            "tuwunel"
        ));
        assert!(answer(
            r#"{"name":"continuwuity","version":"26.11.0"}"#,
            "continuwuity"
        ));
        assert!(!answer(r#"{"errcode":"M_UNRECOGNIZED"}"#, "tuwunel"));
        assert!(!answer("null", "continuwuity"));
    }

    /// The account in use at Synapse, told online by a change at `now`.
    fn told_online(now: Instant) -> Own {
        Own {
            windows: 1,
            teller: Some(Teller::Change),
            read_at: Some(now),
            told: Some((PresenceState::Online, now)),
            kept: true,
            ..Own::default()
        }
    }

    #[test]
    fn read_markers_hold_the_account_at_synapse_after_one_change() {
        let mut now = Instant::now();
        let mut own = told_online(now);
        let mut beats = Vec::new();
        for _ in 0..6 {
            let (at, beat) = own_next(&own, PresenceState::Online, None, now).unwrap();
            assert!(at <= now + OWN_BEAT);
            now = at;
            match beat {
                Beat::Marker => own.marked(now, now + Duration::from_millis(300)),
                Beat::Read => own.read_at = Some(now),
                other => panic!("{other:?}"),
            }
            assert!(own.held(now));
            beats.push(beat);
        }
        use Beat::{Marker, Read};
        assert_eq!(beats, [Marker, Marker, Read, Marker, Marker, Read]);
    }

    #[test]
    fn a_device_synapse_may_have_let_go_is_told_by_a_change() {
        let now = Instant::now();
        let second = Duration::from_secs(1);
        // A beat that came too late: a read, and a change after it, at once.
        let mut own = told_online(now);
        let late = now + OWN_BEAT;
        own.marked(late, now + DEVICE_KEPT + second);
        let after = late + IDLE_RETRY;
        assert!(!own.held(after));
        assert_eq!(
            own_due(&own, PresenceState::Online, after),
            Some((after, Beat::Read))
        );
        // One answered slowly: the next is no marker, and no sooner.
        let mut own = told_online(now);
        own.marked(now + second, now + second * 4);
        assert_eq!(
            own_due(&own, PresenceState::Online, now + second * 5),
            Some((now + second + OWN_BEAT, Beat::Read))
        );
        // A timer that fired late, after a computer slept.
        assert!(!told_online(now).held(now + DEVICE_KEPT));
    }

    #[test]
    fn back_from_idle_a_marker_takes_the_account_online_at_once() {
        let now = Instant::now();
        let mut own = Own {
            told: Some((PresenceState::Unavailable, now)),
            read_now: true,
            // Another device's change has the homeserver limit this one's.
            changes_after: Some(now + Duration::from_secs(9)),
            ..told_online(now)
        };
        let back = now + Duration::from_secs(5);
        let next = |own: &Own| own_next(own, PresenceState::Online, None, back);
        assert_eq!(next(&own), Some((back, Beat::Marker)));
        own.marked(back, back);
        assert_eq!(next(&own), Some((back + OWN_BEAT, Beat::Marker)));
        // Let go meanwhile: by a read and a change, once they are taken.
        own.told = Some((PresenceState::Unavailable, now - DEVICE_KEPT));
        assert_eq!(next(&own), Some((now + Duration::from_secs(9), Beat::Read)));
    }

    #[test]
    fn a_limit_on_reads_never_holds_the_account_in_use() {
        let now = Instant::now();
        let long = now + Duration::from_secs(300);
        let mut own = told_online(now - OWN_BEAT);
        own.read_at = Some(now - OWN_READ_KEPT);
        let next = |own: &Own, wanted, limited| own_next(own, wanted, limited, now);
        assert_eq!(
            next(&own, PresenceState::Online, Some(long)),
            Some((now, Beat::Marker))
        );
        // A pause of the account's own is one of its reads: a marker that
        // failed holds nothing any more.
        own.paused_until = Some(long);
        assert_eq!(
            next(&own, PresenceState::Online, None),
            Some((now, Beat::Marker))
        );
        own.paused_until = None;
        // Nothing is told without the status message just read: idle, and a
        // device let go, wait for the read.
        own.told = Some((PresenceState::Unavailable, now - OWN_BEAT));
        assert_eq!(
            next(&own, PresenceState::Unavailable, Some(long)),
            Some((long, Beat::Read))
        );
        own.told = None;
        assert_eq!(
            next(&own, PresenceState::Online, Some(long)),
            Some((long, Beat::Read))
        );
        // A state set by hand is left alone.
        own = told_online(now - OWN_BEAT);
        own.deferring = true;
        assert_eq!(
            next(&own, PresenceState::Online, Some(long)),
            Some((long, Beat::Read))
        );
        // Elsewhere, nothing is told but after a read.
        own = told_online(now);
        own.teller = Some(Teller::Marker);
        assert_eq!(
            next(&own, PresenceState::Online, Some(long)),
            Some((long.max(now + MARKER_BEAT), Beat::Read))
        );
    }

    #[test]
    fn reads_that_fail_never_hold_the_markers() {
        let start = Instant::now();
        let mut now = start;
        let mut own = told_online(now);
        let (mut reads, mut last) = (0, now);
        while now < start + Duration::from_secs(600) {
            let (at, beat) = own_next(&own, PresenceState::Online, None, now).unwrap();
            now = now.max(at) + OWN_SETTLE;
            if beat == Beat::Marker {
                assert!(now - last <= DEVICE_KEPT, "{:?}", now - last);
                last = now;
                own.marked(now, now);
            } else {
                assert_eq!(beat, Beat::Read);
                reads += 1;
                own.back_off(now);
            }
        }
        assert!((10..=30).contains(&reads), "{reads}");
    }

    /// Synapse, a device it let go: the read fails, and so does the marker
    /// sent in its place. The next try is as far off as after one failure.
    #[test]
    fn a_read_and_its_marker_that_fail_are_one_failure() {
        let now = Instant::now();
        let mut own = told_online(now);
        own.back_off(now);
        own.back_off(now + Duration::from_millis(50));
        assert_eq!(own.failures, 1);
        let again = own.paused_until.unwrap();
        own.back_off(again);
        assert_eq!(own.failures, 2);
        assert!(own.paused_until.unwrap() > again);
    }

    #[test]
    fn a_check_that_failed_holds_nothing_of_the_account_s_own() {
        let now = Instant::now();
        let mut schedule = Schedule::default();
        schedule.answered(&user(0), Outcome::Failed, now);
        assert!(schedule.paused_until.is_some());
        assert_eq!(schedule.limited_at(now), None);
        let pause = Duration::from_secs(12);
        schedule.answered(&user(0), Outcome::Limited(pause), now);
        assert_eq!(schedule.limited_at(now), Some(now + pause));
    }

    #[test]
    fn the_own_row_turns_idle_with_the_change() {
        let now = Instant::now();
        let mut schedule = Schedule::default();
        schedule.set_own(&user(0), PresenceState::Online, now);
        // The read just before the change finds what this Dirac told.
        schedule.answered(&user(0), said(PresenceState::Online, Some(5)), now);
        schedule.set_own(&user(0), PresenceState::Unavailable, now);
        let shown = schedule.told_own(PresenceState::Unavailable, now);
        assert_eq!(
            shown.map(|shown| shown.presence),
            Some(PresenceState::Unavailable)
        );
        // A later read finds another client of the account in use.
        schedule.answered(&user(0), said(PresenceState::Online, Some(5)), now);
        assert_eq!(state_shown(&schedule, 0, now), Some(PresenceState::Online));
    }

    #[test]
    fn nothing_of_others_is_asked_in_the_background() {
        let mut schedule = Schedule::default();
        demand(&mut schedule, vec![user(1)], (0..10).map(user).collect());
        let own = Own {
            windows: 1,
            probe: Probe::Done,
            ..Default::default()
        };
        let now = Instant::now();
        assert_eq!(
            schedule.next(now, own.view(true, Instant::now())),
            Next::Idle
        );
        assert_eq!(
            schedule.next(now, own.view(false, Instant::now())),
            Next::Check(user(1), Kind::Fill)
        );
    }

    #[test]
    fn the_account_s_own_failures_never_hold_the_checks() {
        // The own beats fail for good (no room, refused markers, failing
        // reads): the others' checks go on, the read back first.
        let mut schedule = Schedule::default();
        demand(&mut schedule, vec![user(1)], vec![]);
        let own = Own {
            windows: 1,
            paused_until: Some(Instant::now() + Duration::from_secs(30)),
            failures: 5,
            ..Default::default()
        };
        assert!(!own.view(false, Instant::now()).hold);
        let now = Instant::now();
        assert_eq!(
            schedule.next(now, own.view(false, Instant::now())),
            Next::Probe
        );
        let done = Own {
            probe: Probe::Done,
            ..own
        };
        assert_eq!(
            schedule.next(now, done.view(false, Instant::now())),
            Next::Check(user(1), Kind::Fill)
        );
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
        // No list probes it again, and nothing holds the checks; the first
        // change reads it back.
        assert!(!own.view(false, Instant::now()).probe);
        own.windows = 1;
        assert!(!own.view(false, Instant::now()).hold);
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
        // A homeserver that is down for a while may say for how long.
        assert!(matches!(
            outcome_of_error(error(503, "M_UNKNOWN", "", None)),
            Outcome::Failed
        ));
        assert!(matches!(
            outcome_of_error(error(503, "M_UNKNOWN", "", Some(12_000))),
            Outcome::Limited(pause) if pause == Duration::from_secs(12)
        ));
        assert!(matches!(
            outcome_of_error(error(503, "M_UNKNOWN", "", Some(3_600_000))),
            Outcome::Limited(pause) if pause == MOST_BACKOFF
        ));
        assert!(matches!(
            outcome_of_error(BackendError::new(ErrorCode::Network, "down")),
            Outcome::Failed
        ));
    }

    #[test]
    fn a_look_after_a_failed_first_one_is_a_repeat_held_to_its_pace() {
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
                assert_ne!(*kind, Kind::Fill, "{user} again at {at:?}");
            }
        }
        assert!(sent.len() > users.len(), "{sent:?}");
        keeps_to_recheck(&sent);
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
        schedule.trim(start + ASKED_LATELY);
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
    fn an_old_answer_stays_current() {
        // Dirac 1.9 showed the last presence the sync brought for as long
        // as nothing newer came: an answer is not shown as offline for its
        // age, in a list too large to ask everyone about often, or in one
        // opened again hours later, where the rows in view are asked about
        // again at once.
        let presence = Presence::default();
        let start = Instant::now();
        {
            let mut schedule = presence.schedule.lock().unwrap();
            let id = demand(&mut schedule, vec![user(1)], vec![]);
            run(&mut schedule, start, Duration::from_millis(500), |_| {
                state(PresenceState::Online)
            });
            schedule.demands.retain(|(d, _)| *d != id);
            demand(&mut schedule, vec![], vec![user(1)]);
            match schedule.next(start + Duration::from_secs(2), OwnView::default()) {
                Next::Until(at) => assert!(at >= start + DUE_LISTED_ACTIVE, "{:?}", at - start),
                other => panic!("{other:?}"),
            }
            assert!(schedule.pending.is_empty());
        }
        let shown = presence.known([&user(1)]);
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].presence, PresenceState::Online);
        assert!(!shown[0].stale);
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

    /// A homeserver found to keep no presence is told the account's state
    /// only after it answered that it has nothing of the account: a read
    /// that failed, or that a limit held back, may hide a status message.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn looking_again_changes_nothing_but_a_bare_answer() {
        use serde_json::json;

        let bare = (200, json!({ "presence": "offline" }));
        let read = Arc::new(Mutex::new(bare.clone()));
        let told = Arc::new(Mutex::new(Vec::new()));
        let (account, active, dir, _log) = crate::account::auth::tests::signed_in({
            let (read, told) = (read.clone(), told.clone());
            move |request| {
                if request.path.ends_with("/sync") {
                    std::thread::sleep(Duration::from_millis(100));
                    return Some((200, json!({ "pos": "1" })));
                }
                if !request.path.contains("/presence/") {
                    return None;
                }
                if request.method == "PUT" {
                    told.lock().unwrap().push(request.body.clone());
                    return Some((200, json!({})));
                }
                Some(read.lock().unwrap().clone())
            }
        })
        .await;
        let presence = &active.presence;
        presence.disabled();
        presence.own.lock().unwrap().teller = Some(Teller::Change);
        let mut waited = 0;
        while still_wanted(&active) != PresenceState::Unavailable {
            waited += 1;
            assert!(waited < 200, "the account syncs");
            sleep(Duration::from_millis(50)).await;
        }
        let off = || presence.schedule.lock().unwrap().disabled;

        for unread in [
            (500, json!({ "errcode": "M_UNKNOWN", "error": "no" })),
            (404, json!({ "errcode": "M_NOT_FOUND", "error": "no" })),
            (200, json!({})),
        ] {
            *read.lock().unwrap() = unread.clone();
            look_again(&active).await;
            assert_eq!(told.lock().unwrap().len(), 0, "after {unread:?}");
            assert!(off(), "after {unread:?}");
        }
        *read.lock().unwrap() = bare;
        let now = Instant::now();
        let until = now + Duration::from_secs(60);
        presence.schedule.lock().unwrap().limited(until, now);
        look_again(&active).await;
        assert_eq!(told.lock().unwrap().len(), 0, "while limited");
        assert!(off(), "while limited");
        presence.schedule.lock().unwrap().limited_until = None;

        look_again(&active).await;
        assert_eq!(
            *told.lock().unwrap(),
            [json!({ "presence": "unavailable" })],
            "told once, after the bare answer"
        );
        assert!(off(), "it still keeps none");
        assert!(presence.own.lock().unwrap().look_again > Some(Instant::now()));

        *read.lock().unwrap() = (
            200,
            json!({ "presence": "unavailable", "status_msg": "Lunch", "last_active_ago": 5000 }),
        );
        look_again(&active).await;
        assert_eq!(told.lock().unwrap().len(), 1, "its status message stays");
        assert!(!off(), "presence begins again");

        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An account on a homeserver that takes changes of presence, nobody at
    /// it, with no beats but those a test makes.
    struct Beats {
        account: crate::account::AccountBackend,
        active: Arc<Active>,
        dir: std::path::PathBuf,
        log: crate::account::fake::Log,
        at: Arc<Mutex<Homeserver>>,
    }

    /// What the homeserver of [`Beats`] has and does.
    #[derive(Default)]
    struct Homeserver {
        status: &'static str,
        /// The presence and status message of each change taken.
        told: Vec<String>,
        /// For each read to come: for how many seconds the homeserver takes
        /// no requests from its answer on, and the status message another
        /// device sets then.
        closes: std::collections::VecDeque<(&'static str, &'static str)>,
        /// The next change finds the access token run out, with the same.
        expires: Option<(&'static str, &'static str)>,
        client: Option<Client>,
    }

    impl Homeserver {
        fn close(&mut self, (seconds, status): (&'static str, &'static str)) {
            self.status = status;
            let client = self.client.as_ref().unwrap();
            let after = Some(seconds.as_bytes());
            let now = Instant::now();
            let http = client.http_client();
            http.answered(&client.homeserver(), now, 503, after, b"");
        }

        fn answer(&mut self, request: &crate::account::fake::Received) -> (u16, serde_json::Value) {
            use serde_json::json;

            if request.method == "PUT" {
                if let Some(closes) = self.expires.take() {
                    self.close(closes);
                    return (
                        401,
                        json!({ "errcode": "M_UNKNOWN_TOKEN", "error": "expired", "soft_logout": true }),
                    );
                }
                let said = |key| request.body[key].as_str().unwrap_or_default();
                self.told
                    .push(format!("{}: {}", said("presence"), said("status_msg")));
                return (200, json!({}));
            }
            let read = self.status;
            if let Some(closes) = self.closes.pop_front() {
                self.close(closes);
            }
            (
                200,
                json!({ "presence": "unavailable", "status_msg": read, "last_active_ago": 5000 }),
            )
        }
    }

    impl Beats {
        /// The account, told idle once, with the status message "Before".
        async fn start() -> Self {
            use serde_json::json;

            let at = Arc::new(Mutex::new(Homeserver {
                status: "Before",
                ..Default::default()
            }));
            let homeserver = at.clone();
            let (account, active, dir, log) = crate::account::auth::tests::signed_in_asking(
                |request| {
                    let token = |n: u8| {
                        json!({
                            "user_id": "@me:example.org", "device_id": "DEVICE",
                            "access_token": format!("token-{n}"),
                            "refresh_token": format!("refresh-{n}"),
                        })
                    };
                    match (request.method.as_str(), request.path.as_str()) {
                        ("POST", "/_matrix/client/v3/login") => Some((200, token(1))),
                        ("POST", "/_matrix/client/v3/refresh") => Some((200, token(2))),
                        _ => None,
                    }
                },
                move |request| {
                    if request.path.ends_with("/sync") {
                        std::thread::sleep(Duration::from_millis(100));
                        return Some((200, json!({ "pos": "1" })));
                    }
                    if request.path.contains("/join") {
                        return Some((200, json!({ "room_id": "!hall:example.org" })));
                    }
                    if request.path.ends_with("/leave") || request.path.ends_with("/read_markers") {
                        return Some((200, json!({})));
                    }
                    request
                        .path
                        .contains("/presence/")
                        .then(|| homeserver.lock().unwrap().answer(request))
                },
            )
            .await;
            {
                let mut own = active.presence.own.lock().unwrap();
                own.paused_until = Some(Instant::now() + Duration::from_secs(60 * 60));
                own.teller = Some(Teller::Change);
                own.probe = Probe::Done;
            }
            at.lock().unwrap().client = Some(active.client.clone());
            let hall = matrix_sdk::ruma::room_id!("!hall:example.org");
            active.client.join_room_by_id(hall).await.unwrap();
            let mut waited = 0;
            while still_wanted(&active) != PresenceState::Unavailable {
                waited += 1;
                assert!(waited < 200, "the account syncs");
                sleep(Duration::from_millis(50)).await;
            }
            let this = Self {
                account,
                active,
                dir,
                log,
                at,
            };
            let before = this.reads();
            read_own(&this.active).await;
            assert_eq!(this.told(), ["unavailable: Before"]);
            assert_eq!(this.reads() - before, 1, "one read for a change");
            this
        }

        /// Leaves the account's only room, does `beat` in none, and joins
        /// the room again.
        async fn in_no_room(&self, beat: impl Future<Output = ()>) {
            let hall = matrix_sdk::ruma::room_id!("!hall:example.org");
            let client = &self.active.client;
            client.get_room(hall).unwrap().leave().await.unwrap();
            assert!(client.joined_rooms().is_empty());
            beat.await;
            client.join_room_by_id(hall).await.unwrap();
            assert_eq!(client.joined_rooms().len(), 1);
        }

        fn held(&self) -> bool {
            self.active
                .presence
                .own
                .lock()
                .unwrap()
                .held(Instant::now())
        }

        fn reads(&self) -> usize {
            let log = self.log.lock().unwrap();
            log.iter()
                .filter(|line| line.starts_with("GET") && line.contains("/presence/"))
                .count()
        }

        fn told(&self) -> Vec<String> {
            self.at.lock().unwrap().told.clone()
        }

        async fn end(self) {
            // It holds the client.
            self.at.lock().unwrap().client = None;
            drop(self.active);
            self.account.shutdown().await;
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// A change that finds the rate limit gate closed after its read, for
    /// however short, does not put the status message it read back over one
    /// another device set meanwhile: it is dropped, and the next beat reads
    /// again. The same when the gate closes again after that read.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_change_held_at_the_gate_never_brings_an_old_status_back() {
        let beats = Beats::start().await;
        for (closes, last) in [
            (vec![("1", "After")], "After"),
            (vec![("5", "Later")], "Later"),
            (vec![("1", "Again"), ("1", "At last")], "At last"),
        ] {
            let (told, reads, times) = (beats.told(), beats.reads(), closes.len());
            beats.at.lock().unwrap().closes.extend(closes);
            for _ in 0..=times {
                read_own(&beats.active).await;
            }
            assert_eq!(beats.told()[told.len()..], [format!("unavailable: {last}")]);
            assert_eq!(beats.reads() - reads, times + 1, "{last}");
        }
        beats.end().await;
    }

    /// A change refused because the access token ran out is not sent again
    /// once there is a new one, by when the gate closed and another device
    /// set a status message: the account is read again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_change_is_not_repeated_with_a_new_token() {
        let beats = Beats::start().await;
        beats.at.lock().unwrap().expires = Some(("1", "After"));
        read_own(&beats.active).await;
        assert_eq!(
            beats.active.client.access_token().as_deref(),
            Some("token-2")
        );
        read_own(&beats.active).await;
        assert_eq!(beats.told(), ["unavailable: Before", "unavailable: After"]);
        beats.end().await;
    }

    /// The user comes back while the homeserver takes no requests: idle, as
    /// it was to be told before, is not told once it takes them again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn idle_held_at_the_gate_is_not_told_once_the_user_is_back() {
        let beats = Beats::start().await;
        beats.at.lock().unwrap().closes.push_back(("1", "Before"));
        let active = beats.active.clone();
        let beat = tokio::spawn(async move { read_own(&active).await });
        while !beats.at.lock().unwrap().closes.is_empty() {
            sleep(Duration::from_millis(20)).await;
        }
        // The answer is read, and the change under way.
        sleep(Duration::from_millis(300)).await;
        beats.active.presence.own.lock().unwrap().last_input = Some(Instant::now());
        assert_eq!(still_wanted(&beats.active), PresenceState::Online);
        beat.await.unwrap();
        assert_eq!(beats.told(), ["unavailable: Before"]);
        beats.end().await;
    }

    /// What was told in no room went to nobody, so in the first room the
    /// account is taken online by a change, and not held by read markers
    /// that do nothing for a device Synapse does not have.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_state_recorded_in_no_room_is_not_held_by_a_marker() {
        let beats = Beats::start().await;
        let active = &beats.active;
        beats.in_no_room(read_own(active)).await;
        assert_eq!(beats.told(), ["unavailable: Before"]);
        assert!(!beats.held(), "idle, recorded only");
        active.presence.own.lock().unwrap().last_input = Some(Instant::now());
        read_own(active).await;
        assert_eq!(beats.told(), ["unavailable: Before", "online: Before"]);
        assert!(beats.held(), "online by a change");

        beats.in_no_room(send_marker(active)).await;
        assert!(!beats.held(), "online by a marker that went nowhere");
        // The marker that follows a read that failed.
        send_marker(active).await;
        assert!(!beats.held(), "a marker for a device never told of");
        read_own(active).await;
        assert_eq!(beats.told().len(), 3);
        assert!(beats.held());
        beats.end().await;
    }

    /// Synapse is known by its versions, and asked nothing more; another
    /// homeserver is asked for its name.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn synapse_is_found_out_by_one_request() {
        use std::sync::atomic::{AtomicBool, Ordering};

        use serde_json::json;

        let synapse = Arc::new(AtomicBool::new(true));
        let (account, active, dir, log) = crate::account::auth::tests::signed_in_asking(
            {
                let synapse = synapse.clone();
                move |request| {
                    let mut features = json!({ "org.matrix.simplified_msc3575": true });
                    if synapse.load(Ordering::SeqCst) {
                        features["io.element.e2ee_forced.public"] = json!(false);
                    }
                    (request.path == "/_matrix/client/versions").then(|| {
                        (
                            200,
                            json!({ "versions": ["v1.11"], "unstable_features": features }),
                        )
                    })
                }
            },
            |request| {
                if request.path.ends_with("/sync") {
                    std::thread::sleep(Duration::from_millis(100));
                    return Some((200, json!({ "pos": "1" })));
                }
                None
            },
        )
        .await;
        {
            // Only the question asked here.
            let mut own = active.presence.own.lock().unwrap();
            own.paused_until = Some(Instant::now() + Duration::from_secs(60 * 60));
            own.probe = Probe::Done;
        }
        let names_asked = || {
            let log = log.lock().unwrap();
            log.iter()
                .filter(|line| line.contains("/server_version"))
                .count()
        };
        // One the account asked at its start is answered by now.
        sleep(Duration::from_millis(500)).await;
        assert_eq!(names_asked(), 0, "at the start");
        active.presence.own.lock().unwrap().teller = None;
        learn_teller(&active).await;
        assert_eq!(names_asked(), 0);
        assert_eq!(
            active.presence.own.lock().unwrap().teller,
            Some(Teller::Change)
        );
        synapse.store(false, Ordering::SeqCst);
        active.presence.own.lock().unwrap().teller = None;
        learn_teller(&active).await;
        assert_eq!(names_asked(), 2, "each name asked for once");

        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A read of presence the homeserver, or a proxy, refuses holds nothing
    /// else back: not a message, nor the read marker that keeps the account
    /// online. A read marker refused holds everything, as any other request.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_refused_read_of_presence_holds_no_other_request() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        use serde_json::json;

        let refusal = Arc::new(Mutex::new((503, json!({}))));
        let markers = Arc::new(AtomicUsize::new(0));
        let refuse_markers = Arc::new(AtomicBool::new(false));
        let (account, active, dir, _) = crate::account::auth::tests::signed_in({
            let (refusal, markers) = (refusal.clone(), markers.clone());
            let refuse_markers = refuse_markers.clone();
            move |request| {
                if request.path.ends_with("/sync") {
                    std::thread::sleep(Duration::from_millis(100));
                    return Some((200, json!({ "pos": "1" })));
                }
                if request.path.contains("/join") {
                    return Some((200, json!({ "room_id": "!hall:example.org" })));
                }
                if request.path.ends_with("/read_markers") {
                    if refuse_markers.load(Ordering::SeqCst) {
                        return Some((503, json!({ "retry_after_ms": 30_000 })));
                    }
                    markers.fetch_add(1, Ordering::SeqCst);
                    return Some((200, json!({})));
                }
                request
                    .path
                    .contains("/presence/")
                    .then(|| refusal.lock().unwrap().clone())
            }
        })
        .await;
        active.presence.own.lock().unwrap().paused_until =
            Some(Instant::now() + Duration::from_secs(60 * 60));
        let hall = matrix_sdk::ruma::room_id!("!hall:example.org");
        active.client.join_room_by_id(hall).await.unwrap();
        let mut waited = 0;
        while still_wanted(&active) == PresenceState::Offline {
            waited += 1;
            assert!(waited < 200, "the account syncs");
            sleep(Duration::from_millis(50)).await;
        }
        let homeserver = active.client.homeserver();
        let held = || matrix_sdk::homeserver_refused_until(&homeserver).is_some();
        for (status, body) in [
            (503, json!({ "errcode": "M_UNKNOWN", "error": "Down" })),
            (
                503,
                json!({ "errcode": "M_UNKNOWN", "retry_after_ms": 30_000 }),
            ),
            (
                429,
                json!({ "errcode": "M_UNKNOWN", "error": "Server is unavailable" }),
            ),
            (
                429,
                json!({ "errcode": "M_LIMIT_EXCEEDED", "retry_after_ms": 30_000 }),
            ),
        ] {
            *refusal.lock().unwrap() = (status, body.clone());
            let before = markers.load(Ordering::SeqCst);
            let read = presence_request(&active.client, &active.user_id, None).await;
            assert!(read.is_err(), "{status} {body}");
            assert!(!held(), "{status} {body}");
            let sent = Instant::now();
            send_marker(&active).await;
            assert_eq!(
                markers.load(Ordering::SeqCst),
                before + 1,
                "{status} {body}"
            );
            assert!(sent.elapsed() < Duration::from_secs(1), "{status} {body}");
        }
        refuse_markers.store(true, Ordering::SeqCst);
        send_marker(&active).await;
        assert!(held());

        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A homeserver that refused to tell of anyone, and then does again, is
    /// told of the account at once, however long its own pause had become:
    /// the account may stand under "Offline" for everyone meanwhile.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn presence_answered_again_ends_the_pause_of_the_own() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        use serde_json::json;

        let checks = Arc::new(AtomicUsize::new(0));
        let own_reads = Arc::new(AtomicUsize::new(0));
        let (account, active, dir, _) = crate::account::auth::tests::signed_in({
            let (checks, own_reads) = (checks.clone(), own_reads.clone());
            move |request| {
                if request.path.ends_with("/sync") {
                    std::thread::sleep(Duration::from_millis(100));
                    return Some((200, json!({ "pos": "1" })));
                }
                if !request.path.contains("/presence/") {
                    return None;
                }
                let there = json!({ "presence": "online", "last_active_ago": 5000 });
                if request.path.contains("u7") {
                    let first = checks.fetch_add(1, Ordering::SeqCst) == 0;
                    return Some(if first {
                        (503, json!({}))
                    } else {
                        (200, there)
                    });
                }
                if request.method == "GET" {
                    own_reads.fetch_add(1, Ordering::SeqCst);
                }
                Some((200, there))
            }
        })
        .await;
        let presence = &active.presence;
        {
            let mut own = presence.own.lock().unwrap();
            own.probe = Probe::Done;
            own.teller = Some(Teller::Change);
            own.failures = 4;
            own.paused_until = Some(Instant::now() + Duration::from_secs(60 * 60));
        }
        let open = presence.demand(vec![user(7)], vec![]);
        let wait = async |what: &str, done: &dyn Fn() -> bool| {
            let mut waited = 0;
            while !done() {
                waited += 1;
                assert!(waited < 300, "{what}");
                sleep(Duration::from_millis(50)).await;
            }
        };
        wait("refused", &|| checks.load(Ordering::SeqCst) == 1).await;
        sleep(Duration::from_secs(1)).await;
        let before = own_reads.load(Ordering::SeqCst);
        wait("answered", &|| checks.load(Ordering::SeqCst) == 2).await;
        wait("the account is read", &|| {
            own_reads.load(Ordering::SeqCst) > before
        })
        .await;

        drop(open);
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Where the homeserver keeps one state for all of an account's devices,
    /// the only device of an account tells idle as soon as nobody is at it,
    /// though the account is online: by itself.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_only_device_of_an_account_tells_idle_at_once() {
        use serde_json::json;

        let told = Arc::new(Mutex::new(Vec::new()));
        let (account, active, dir, _) = crate::account::auth::tests::signed_in({
            let told = told.clone();
            move |request| {
                if request.path.ends_with("/sync") {
                    std::thread::sleep(Duration::from_millis(100));
                    return Some((200, json!({ "pos": "1" })));
                }
                if request.path.contains("/join") {
                    return Some((200, json!({ "room_id": "!hall:example.org" })));
                }
                if !request.path.contains("/presence/") {
                    return None;
                }
                if request.method == "PUT" {
                    told.lock().unwrap().push(request.body.clone());
                    return Some((200, json!({})));
                }
                Some((
                    200,
                    json!({
                        "presence": "online", "status_msg": "Reading", "last_active_ago": 5000,
                    }),
                ))
            }
        })
        .await;
        {
            let mut own = active.presence.own.lock().unwrap();
            own.paused_until = Some(Instant::now() + Duration::from_secs(60 * 60));
            own.teller = Some(Teller::Marker);
            own.probe = Probe::Done;
        }
        let hall = matrix_sdk::ruma::room_id!("!hall:example.org");
        active.client.join_room_by_id(hall).await.unwrap();
        let mut waited = 0;
        while still_wanted(&active) != PresenceState::Unavailable {
            waited += 1;
            assert!(waited < 200, "the account syncs");
            sleep(Duration::from_millis(50)).await;
        }
        read_own(&active).await;
        assert_eq!(
            *told.lock().unwrap(),
            [json!({ "presence": "unavailable", "status_msg": "Reading" })]
        );

        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The roster as a reread takes it, without the account's limits on
    /// how often a member list is fetched (`Active::sync_roster`): the
    /// list loaded where it is not all here, then read.
    async fn sync_roster(room: &Room, presence: &Presence) -> Vec<OwnedUserId> {
        if !room.are_members_synced() {
            room.sync_members().await.unwrap();
        }
        roster(room, presence, stored(room).await).await
    }

    async fn stored(room: &Room) -> Vec<Member> {
        let members = room.members_no_sync(RoomMemberships::all()).await.unwrap();
        members.iter().map(super::super::room::member).collect()
    }

    #[tokio::test]
    async fn rereading_the_roster_loads_a_member_list_marked_missing_and_not_a_complete_one() {
        use matrix_sdk::{
            ruma::{
                api::client::sync::sync_events::msc4186 as http, owned_room_id, serde::Raw, user_id,
            },
            test_utils::mocks::MatrixMockServer,
        };
        use serde_json::json;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room_id = owned_room_id!("!presence-roster:example.org");
        let me = client.user_id().unwrap().to_owned();
        let bob = user_id!("@bob:example.org");

        let member = |who: &str, event_id: &str, membership: &str| {
            json!({
                "type": "m.room.member",
                "room_id": room_id,
                "sender": who,
                "state_key": who,
                "event_id": event_id,
                "origin_server_ts": 1,
                "content": { "membership": membership },
            })
        };
        let mut initial = http::response::Room::new();
        initial.required_state = vec![
            Raw::new(&member(me.as_str(), "$me", "join"))
                .unwrap()
                .cast_unchecked(),
            Raw::new(&member(bob.as_str(), "$bob-invite", "invite"))
                .unwrap()
                .cast_unchecked(),
        ];
        let mut sync = http::Response::new("1".to_owned());
        sync.rooms.insert(room_id.clone(), initial);
        client
            .process_sliding_sync_test_helper(&sync, &Default::default())
            .await
            .unwrap();
        let room = client.get_room(&room_id).expect("the room");

        // First load completes the member list with only the viewer joined.
        let guard = crate::account::fake::Scoped::new(
            server
                .mock_get_members()
                .expect_any_access_token()
                .ok(vec![
                    Raw::new(&member(me.as_str(), "$me", "join"))
                        .unwrap()
                        .cast_unchecked(),
                    Raw::new(&member(bob.as_str(), "$bob-invite", "invite"))
                        .unwrap()
                        .cast_unchecked(),
                ])
                .expect(1)
                .mount_as_scoped()
                .await,
        );
        let presence = Presence::default();
        assert_eq!(sync_roster(&room, &presence).await, vec![me.clone()]);
        assert!(room.are_members_synced());
        // Rereading while the list is complete asks the homeserver nothing.
        assert_eq!(sync_roster(&room, &presence).await, vec![me.clone()]);
        drop(guard);

        // Bob joins, shown only in the timeline (as Continuwuity sends it):
        // the stored list stays behind and is marked missing.
        let mut update = http::response::Room::new();
        update.timeline = vec![
            Raw::new(&member(bob.as_str(), "$bob-join", "join"))
                .unwrap()
                .cast_unchecked(),
        ];
        let mut sync = http::Response::new("2".to_owned());
        sync.rooms.insert(room_id.clone(), update);
        client
            .process_sliding_sync_test_helper(&sync, &Default::default())
            .await
            .unwrap();
        assert!(!room.are_members_synced());
        // Reading only the store misses Bob (what `Woke::Reread` did before).
        assert_eq!(
            roster(&room, &presence, stored(&room).await).await,
            vec![me.clone()]
        );

        // Rereading through `sync_roster` loads the full list and includes Bob.
        let _guard = crate::account::fake::Scoped::new(
            server
                .mock_get_members()
                .expect_any_access_token()
                .ok(vec![
                    Raw::new(&member(me.as_str(), "$me", "join"))
                        .unwrap()
                        .cast_unchecked(),
                    Raw::new(&member(bob.as_str(), "$bob-join", "join"))
                        .unwrap()
                        .cast_unchecked(),
                ])
                .expect(1)
                .mount_as_scoped()
                .await,
        );
        let after = sync_roster(&room, &presence).await;
        assert!(
            after.contains(&me) && after.contains(&bob.to_owned()),
            "{after:?}"
        );
        assert!(room.are_members_synced());
    }
}
