//! Who is shown typing in each room: the one place that decides it, for the
//! `typing` stream of a room and for `typingRooms`.
//!
//! Someone is typing for as long as the homeserver's latest `m.typing` for
//! the room names them. No timer ends that: a homeserver says nothing while
//! its own user goes on renewing a notice (Synapse answers a renewal of a
//! notice it still keeps with no event at all), so the time since a notice
//! says nothing about whether it still holds.
//!
//! A new message from someone ends their typing at once, before the
//! `m.typing` that ends it comes (one sent before they were named is history,
//! which a room brings again when it comes back into the sync: see
//! [`SYNC_LAG_MS`]), and "Drop Typing Status" ends it for
//! everyone the room shows. Either way they stay hidden, in the room and in
//! the room list, until an `m.typing` leaves them out (the homeserver heard
//! that they stopped) and a later one names them again.
//!
//! When an `m.typing` stops naming someone, the room itself keeps showing
//! them for [`STOPPED_SHOWN_MS`], so that the line does not vanish just
//! before their message arrives. That message ends it at once, and naming
//! them again makes them typing again. The room list does not show them.
//!
//! Each room shows its typers in the order this run first showed them: a
//! notice that names the same people in another order, someone stopping or
//! typing again moves nobody, and a newcomer comes last. Users the account
//! ignores are never shown, and show again once no longer ignored while the
//! homeserver still names them.
//!
//! An end that never comes cannot leave anyone shown for good:
//! - while the sync cannot bring what the homeserver says, nobody is known to
//!   be typing once that has lasted longer than a notice lives
//!   ([`NOTICE_LIVES_MS`]), counted from the room list sync's last answer
//!   whatever restarts it went through: [`Typers::forget`]. A shorter
//!   outage keeps everything, and the homeserver brings every change since
//!   when the sync resumes.
//! - some ends can be missed with no sign of it: a homeserver that restarts
//!   forgets every notice and sends no end (Synapse keeps them only in
//!   memory), and a room that is outside the sync's window while an end is
//!   sent never hears it (Synapse's own comment on its typing extension).
//!   Only a backstop can catch those: a room whose last `m.typing` is
//!   [`BACKSTOP_MS`] old shows nobody. It is far longer than any healthy
//!   sender goes without an `m.typing` for the room: a client stops its
//!   notice when the user pauses for a few seconds, and each stop and start
//!   is an event.
//! - a UI that reattaches to a new backend (a new build, a restarted worker)
//!   keeps what the old one showed, which the new one cannot confirm: what is
//!   unchanged since the stored sync position the homeserver does not say
//!   again. A room's stream that this run heard nothing of is therefore
//!   partial, and the room counts as vouched for since it was opened
//!   ([`Typers::vouch`]). As with a lost sync, nothing it cannot confirm
//!   outlives a notice: [`NOTICE_LIVES_MS`] after it was opened the room
//!   shows nobody, with a complete snapshot, unless the homeserver spoke of
//!   it first. Someone who still types is then shown again by their next
//!   notice. The room list is vouched for in the same way for the first
//!   [`NOTICE_LIVES_MS`] of the run ([`Typers::vouch_list`], [`ListStream`]):
//!   its snapshot is partial, so the rows keep who they showed, and a room
//!   the homeserver spoke of is said at once (who types there, or that
//!   nobody does). Then a complete snapshot ends what was not confirmed.
//!   Ending a room's vouch also ends it in the list. A lost sync and a change
//!   to whom the account ignores end every vouch at once (the account's own
//!   act takes a blocked user off the screen).

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};

use matrix_sdk::{
    Client, Room, SyncHealth,
    event_handler::{EventHandlerDropGuard, RawEvent},
    executor::{AbortOnDrop, spawn},
    ruma::{
        OwnedUserId,
        events::{AnySyncMessageLikeEvent, typing::SyncTypingEvent},
        time::Instant,
    },
    sleep::sleep,
};
use matrix_sdk_ui::sync_service::SyncService;
use tokio::sync::{Notify, watch};

use crate::util::now_ms;

/// How long the room keeps showing someone the homeserver stopped naming.
pub(crate) const STOPPED_SHOWN_MS: u64 = 5_000;

/// The longest a notice lives on a homeserver that hears nothing more of it:
/// Synapse keeps another server's notice 60 seconds, which that server
/// renews every 40; a client's own notice lives as long as it asked (30
/// seconds is usual), and Continuwuity and Tuwunel hold one 15 to 45.
pub(crate) const NOTICE_LIVES_MS: u64 = 60_000;

/// How long a healthy sync may go without an answer: the long poll the room
/// list asks for, which the homeserver ends with nothing to say.
pub(crate) const QUIET_POLL_MS: u64 = 30_000;

/// See the module: how long after its last `m.typing` a room shows nobody.
pub(crate) const BACKSTOP_MS: u64 = 10 * 60_000;

/// How far before someone was first named a message of theirs may have been
/// sent and still end their typing, when the homeserver said how long ago it
/// was sent (`unsigned.age`): the time a sync takes to bring both. A message
/// from before that is history (the last messages a room brings when it
/// comes into the sync again, as on a new backend), not one they just sent.
pub(crate) const SYNC_LAG_MS: u64 = 5_000;

/// The same, for a homeserver that does not say how long ago (see
/// [`SentAt::Stamped`]): the clocks of the sender's homeserver and of this
/// device differ.
pub(crate) const CLOCKS_DIFFER_MS: u64 = 30_000;

/// When a message was sent.
#[derive(Clone, Copy, Debug)]
pub(crate) enum SentAt {
    /// On this device's clock: from how long ago the homeserver said it was
    /// sent.
    Measured(u64),
    /// The time the sender's homeserver gave it, on a clock that may differ.
    Stamped(u64),
}

#[derive(Clone, Debug)]
struct Typer {
    user_id: String,
    /// When the current run of `m.typing` naming them began here.
    since: u64,
    /// Their place in the room's order.
    place: u64,
    /// Ended by a message of theirs, or dropped, while still named.
    hidden: bool,
    /// No longer named: until when the room shows them.
    stopped_until: Option<u64>,
}

#[derive(Clone, Debug, Default)]
struct RoomTypers {
    /// In the order they were first shown.
    typers: Vec<Typer>,
    /// When the last `m.typing` for the room came, or since when the room
    /// is vouched for.
    heard: u64,
    /// Opened, and nothing heard of in this run (see the module).
    vouched: bool,
}

impl RoomTypers {
    /// Whether anything about the room is still to end.
    fn pending(&self) -> bool {
        self.vouched || !self.typers.is_empty()
    }

    fn visible(&self) -> bool {
        self.vouched || self.typers.iter().any(|typer| !typer.hidden)
    }
}

/// Who is typing in every room this run heard of, without the account
/// itself. Times are milliseconds since the epoch.
#[derive(Debug, Default)]
pub(crate) struct Typers {
    rooms: HashMap<String, RoomTypers>,
    /// The place the next newcomer takes.
    next_place: u64,
    /// Until when the room list is only vouched for (see the module).
    list_vouched_until: Option<u64>,
}

impl Typers {
    /// Takes in a room's `m.typing`, which names everyone typing there.
    pub(crate) fn typing(&mut self, room_id: &str, user_ids: Vec<String>, now: u64) {
        let room = self.rooms.entry(room_id.to_owned()).or_default();
        room.heard = now;
        room.vouched = false;
        let named: HashSet<&str> = user_ids.iter().map(String::as_str).collect();
        room.typers.retain_mut(|typer| {
            let still = named.contains(typer.user_id.as_str());
            match (still, typer.stopped_until) {
                (true, _) => typer.stopped_until = None,
                (false, None) if typer.hidden => return false,
                (false, None) => typer.stopped_until = Some(now + STOPPED_SHOWN_MS),
                (false, Some(_)) => {}
            }
            true
        });
        for user_id in user_ids {
            if room.typers.iter().any(|typer| typer.user_id == user_id) {
                continue;
            }
            room.typers.push(Typer {
                user_id,
                since: now,
                place: self.next_place,
                hidden: false,
                stopped_until: None,
            });
            self.next_place += 1;
        }
    }

    /// Takes in a new message of `sender` in a room, which the sync brought
    /// with its time on the sender's homeserver.
    pub(crate) fn message(&mut self, room_id: &str, sender: &str, sent: SentAt) {
        let Some(room) = self.rooms.get_mut(room_id) else {
            return;
        };
        let after = |since: u64| match sent {
            SentAt::Measured(at) => at + SYNC_LAG_MS >= since,
            SentAt::Stamped(at) => at + CLOCKS_DIFFER_MS >= since,
        };
        room.typers.retain_mut(|typer| {
            if typer.user_id != sender || !after(typer.since) {
                return true;
            }
            typer.hidden = true;
            typer.stopped_until.is_none()
        });
    }

    /// "Drop Typing Status": hides everyone the room shows now until the
    /// homeserver names them anew. Whether anyone was shown.
    pub(crate) fn drop_shown(&mut self, room_id: &str) -> bool {
        let Some(room) = self.rooms.get_mut(room_id) else {
            return false;
        };
        // What a room only vouched for shows (see the module) goes as well.
        let shown = room.visible();
        room.vouched = false;
        room.typers.retain_mut(|typer| {
            typer.hidden = true;
            typer.stopped_until.is_none()
        });
        shown
    }

    /// A room's typing is shown from now on: a room this run heard nothing
    /// of is vouched for (see the module).
    pub(crate) fn vouch(&mut self, room_id: &str, now: u64) {
        self.rooms
            .entry(room_id.to_owned())
            .or_insert_with(|| RoomTypers {
                heard: now,
                vouched: true,
                ..Default::default()
            });
    }

    /// The room list's typing is vouched for from now on (see the module):
    /// what it showed before this run stays until confirmed or until
    /// [`NOTICE_LIVES_MS`] from now.
    pub(crate) fn vouch_list(&mut self, now: u64) {
        self.list_vouched_until = Some(now + NOTICE_LIVES_MS);
    }

    /// Ends every vouch, of the rooms and of the list, at once: they show
    /// nobody but whom this run heard of. Whether anything changed.
    pub(crate) fn unvouch(&mut self) -> bool {
        let mut changed = self.list_vouched_until.take().is_some();
        for room in self.rooms.values_mut() {
            changed |= std::mem::take(&mut room.vouched);
        }
        changed
    }

    /// The rooms this run can say of, while the room list is vouched for;
    /// `None` once it can say of every room.
    pub(crate) fn list_heard(&self) -> Option<HashSet<String>> {
        self.list_vouched_until?;
        Some(
            self.rooms
                .iter()
                .filter(|(_, room)| !room.vouched)
                .map(|(room_id, _)| room_id.clone())
                .collect(),
        )
    }

    /// Ends what has run its time at `now`. Whether anything shown changed.
    pub(crate) fn expire(&mut self, now: u64) -> bool {
        let mut changed = false;
        if self.list_vouched_until.is_some_and(|until| until <= now) {
            self.list_vouched_until = None;
            changed = true;
        }
        for room in self.rooms.values_mut() {
            if !room.pending() {
                continue;
            }
            if room.vouched && now.saturating_sub(room.heard) >= NOTICE_LIVES_MS {
                room.vouched = false;
                changed = true;
                continue;
            }
            if now.saturating_sub(room.heard) >= BACKSTOP_MS {
                // A long-lost end (see the module).
                changed |= room.visible();
                room.typers.clear();
                room.vouched = false;
                continue;
            }
            room.typers.retain(|typer| {
                let over = typer.stopped_until.is_some_and(|until| until <= now);
                changed |= over;
                !over
            });
        }
        changed
    }

    /// Nobody is known to be typing anywhere any more (see the module).
    /// Whether anything shown changed. The rooms stay known: they show
    /// nobody.
    pub(crate) fn forget(&mut self) -> bool {
        let mut changed = self.list_vouched_until.take().is_some();
        for room in self.rooms.values_mut() {
            changed |= room.visible();
            room.typers.clear();
            room.vouched = false;
        }
        changed
    }

    /// When something next runs its time, if anything will.
    pub(crate) fn next_expiry(&self) -> Option<u64> {
        self.rooms
            .values()
            .filter(|room| room.pending())
            .flat_map(|room| {
                room.typers
                    .iter()
                    .filter_map(|typer| typer.stopped_until)
                    .chain([room.heard
                        + if room.vouched {
                            NOTICE_LIVES_MS
                        } else {
                            BACKSTOP_MS
                        }])
            })
            .chain(self.list_vouched_until)
            .min()
    }

    /// Whether anything is shown, or vouched for, anywhere.
    pub(crate) fn anyone(&self) -> bool {
        self.list_vouched_until.is_some() || self.rooms.values().any(RoomTypers::pending)
    }

    /// Who the room shows, in its order, or `None` while this run cannot
    /// say (a room it heard nothing of, or one only vouched for).
    pub(crate) fn shown(&self, room_id: &str, ignored: &HashSet<String>) -> Option<Vec<String>> {
        let room = self.rooms.get(room_id).filter(|room| !room.vouched)?;
        Some(ordered(room, ignored, |_| true))
    }

    /// Who is typing in each room where anyone is, for the room list.
    pub(crate) fn typing_rooms(&self, ignored: &HashSet<String>) -> Vec<(String, Vec<String>)> {
        self.rooms
            .iter()
            .map(|(room_id, room)| {
                let typing = ordered(room, ignored, |typer| typer.stopped_until.is_none());
                (room_id.clone(), typing)
            })
            .filter(|(_, typing)| !typing.is_empty())
            .collect()
    }
}

fn ordered(
    room: &RoomTypers,
    ignored: &HashSet<String>,
    shows: impl Fn(&Typer) -> bool,
) -> Vec<String> {
    let mut typers: Vec<&Typer> = room
        .typers
        .iter()
        .filter(|typer| !typer.hidden && !ignored.contains(&typer.user_id) && shows(typer))
        .collect();
    typers.sort_by_key(|typer| typer.place);
    typers
        .into_iter()
        .map(|typer| typer.user_id.clone())
        .collect()
}

/// Who is typing in each room where anyone is, and the rooms this run can
/// say of while the room list is vouched for ([`Typers::list_heard`]).
pub(crate) type RoomList = (Vec<(String, Vec<String>)>, Option<HashSet<String>>);

/// What the room list's typing stream sends.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum ListOut {
    /// The rooms someone types in; a partial one only adds (see the module).
    Snap {
        rooms: Vec<(String, Vec<String>)>,
        partial: bool,
    },
    Upsert(String, Vec<String>),
    Remove(String),
}

/// The room list's typing stream: from the rooms someone types in and the
/// rooms this run can say of ([`Typers::list_heard`]), what to send so that
/// the UI keeps what it showed before this run until it is confirmed or the
/// vouch ends (see the module).
#[derive(Debug, Default)]
pub(crate) struct ListStream {
    sent: HashMap<String, Vec<String>>,
    /// While vouched for: the rooms already said of.
    said: Option<HashSet<String>>,
}

impl ListStream {
    pub(crate) fn open(
        rooms: Vec<(String, Vec<String>)>,
        heard: Option<HashSet<String>>,
    ) -> (Self, Vec<ListOut>) {
        let mut out = vec![ListOut::Snap {
            rooms: rooms.clone(),
            partial: heard.is_some(),
        }];
        let sent: HashMap<String, Vec<String>> = rooms.into_iter().collect();
        if let Some(heard) = &heard {
            // A partial snapshot removes nothing: a room said to have nobody
            // typing goes on its own.
            let mut nobody: Vec<&String> = heard
                .iter()
                .filter(|room| !sent.contains_key(*room))
                .collect();
            nobody.sort();
            out.extend(nobody.into_iter().cloned().map(ListOut::Remove));
        }
        (Self { sent, said: heard }, out)
    }

    pub(crate) fn next(
        &mut self,
        rooms: Vec<(String, Vec<String>)>,
        heard: Option<HashSet<String>>,
    ) -> Vec<ListOut> {
        let state: HashMap<String, Vec<String>> = rooms.iter().cloned().collect();
        let Some(heard) = heard else {
            if self.said.take().is_some() {
                // The vouch ended: what this run did not confirm goes.
                self.sent = state;
                return vec![ListOut::Snap {
                    rooms,
                    partial: false,
                }];
            }
            return self.diff(state);
        };
        let mut out = Vec::new();
        let said = self.said.get_or_insert_with(HashSet::new);
        let mut newly: Vec<&String> = heard
            .iter()
            .filter(|room| !said.contains(*room) && !state.contains_key(*room))
            .filter(|room| !self.sent.contains_key(*room))
            .collect();
        newly.sort();
        out.extend(newly.into_iter().cloned().map(ListOut::Remove));
        said.extend(heard);
        out.extend(self.diff(state));
        out
    }

    fn diff(&mut self, state: HashMap<String, Vec<String>>) -> Vec<ListOut> {
        let mut out: Vec<ListOut> = self
            .sent
            .keys()
            .filter(|room| !state.contains_key(*room))
            .cloned()
            .map(ListOut::Remove)
            .collect();
        for (room, users) in &state {
            if self.sent.get(room) != Some(users) {
                out.push(ListOut::Upsert(room.clone(), users.clone()));
            }
        }
        self.sent = state;
        out
    }
}

/// Whether the sync has been unable to bring what the homeserver says for
/// longer than a notice lives. The times are how long ago the room list
/// sync last answered (or this run began, before its first answer), and how
/// much longer the wall clock ran than the monotonic one since the last look
/// (a device asleep runs neither its sync nor, on most systems, its
/// monotonic clock).
pub(crate) fn sync_lost(unanswered_ms: u64, asleep_ms: u64) -> bool {
    unanswered_ms > QUIET_POLL_MS + NOTICE_LIVES_MS || asleep_ms > NOTICE_LIVES_MS
}

/// How often the sync is looked at while anyone is shown.
const LOOK_EVERY: Duration = Duration::from_secs(10);

/// The typers, the users the account ignores, and when the clocks were last
/// read.
struct Held {
    typers: Typers,
    ignored: HashSet<String>,
    /// When this run began: what the sync's silence counts from before its
    /// first answer.
    began: Instant,
    /// The wall clock and the monotonic one at the last look.
    looked: Option<(u64, Instant)>,
}

impl Default for Held {
    fn default() -> Self {
        Self {
            typers: Typers::default(),
            ignored: HashSet::new(),
            began: Instant::now(),
            looked: None,
        }
    }
}

impl Held {
    /// Before anything new is taken in: forgets everyone when the sync could
    /// not bring what the homeserver said for longer than a notice lives.
    /// Whether anything shown changed.
    fn look(&mut self, health: &SyncHealth) -> bool {
        let (wall, now) = (now_ms(), Instant::now());
        let asleep = self.looked.map_or(0, |(wall_then, then)| {
            let ran = u64::try_from(now.saturating_duration_since(then).as_millis()).unwrap_or(0);
            wall.saturating_sub(wall_then).saturating_sub(ran)
        });
        self.looked = Some((wall, now));
        // The last answer stays through every stop and restart of the sync.
        let unanswered = now.saturating_duration_since(health.answered.unwrap_or(self.began));
        let unanswered = u64::try_from(unanswered.as_millis()).unwrap_or(u64::MAX);
        let mut changed = self.typers.expire(wall);
        if sync_lost(unanswered, asleep) {
            changed |= self.typers.forget();
        }
        changed
    }

    fn shown(&self, room_id: &str) -> Option<Vec<String>> {
        self.typers.shown(room_id, &self.ignored)
    }
}

/// The account's [`Typers`], fed by the sync, for as long as it is kept.
pub(crate) struct TypingNow {
    held: Arc<Mutex<Held>>,
    changed: watch::Sender<()>,
    wake: Arc<Notify>,
    _typing: EventHandlerDropGuard,
    _messages: EventHandlerDropGuard,
    _driver: AbortOnDrop<()>,
}

impl TypingNow {
    pub(crate) fn listen(
        client: &Client,
        own_user_id: OwnedUserId,
        sync: &Arc<SyncService>,
    ) -> Self {
        let held: Arc<Mutex<Held>> = Default::default();
        let changed = watch::Sender::new(());
        let wake = Arc::new(Notify::new());
        // Weak: the client keeps the handlers, and nothing here may keep the
        // client once the account lets it go.
        let health = {
            let sync = Arc::downgrade(sync);
            move || {
                sync.upgrade()
                    .map(|sync| sync.health().room_list)
                    .unwrap_or_default()
            }
        };
        let typing = client.add_event_handler({
            let (held, changed, wake, health) =
                (held.clone(), changed.clone(), wake.clone(), health.clone());
            let own_user_id = own_user_id.clone();
            move |event: SyncTypingEvent, room: Room| {
                let user_ids = event
                    .content
                    .user_ids
                    .into_iter()
                    .filter(|user_id| *user_id != own_user_id)
                    .map(|user_id| user_id.to_string())
                    .collect();
                let mut held = held.lock().unwrap();
                held.look(&health());
                held.typers
                    .typing(room.room_id().as_str(), user_ids, now_ms());
                drop(held);
                changed.send_replace(());
                wake.notify_one();
                async {}
            }
        });
        let messages = client.add_event_handler({
            let (held, changed, wake, health) =
                (held.clone(), changed.clone(), wake.clone(), health.clone());
            move |event: AnySyncMessageLikeEvent, room: Room, raw: RawEvent| {
                if event.sender() != &*own_user_id && ends_typing(&event) {
                    let sent = sent_at(&raw, u64::from(event.origin_server_ts().0));
                    let mut held = held.lock().unwrap();
                    let looked = held.look(&health());
                    let room_id = room.room_id().as_str();
                    let shown = held.shown(room_id);
                    held.typers.message(room_id, event.sender().as_str(), sent);
                    let ended = held.shown(room_id) != shown;
                    drop(held);
                    if looked || ended {
                        changed.send_replace(());
                        wake.notify_one();
                    }
                }
                async {}
            }
        });
        let mut ignoring = client.subscribe_to_ignore_user_list_changes();
        {
            let mut held = held.lock().unwrap();
            held.ignored = ignoring.get().iter().map(|u| u.to_string()).collect();
            held.typers.vouch_list(now_ms());
        }
        let driver = spawn({
            let (held, changed, wake) = (held.clone(), changed.clone(), wake.clone());
            async move {
                loop {
                    let (next, anyone) = {
                        let held = held.lock().unwrap();
                        (held.typers.next_expiry(), held.typers.anyone())
                    };
                    let now = now_ms();
                    let wait = next
                        .map(|at| Duration::from_millis(at.saturating_sub(now)))
                        .into_iter()
                        .chain(anyone.then_some(LOOK_EVERY))
                        .min();
                    let mut looked = false;
                    tokio::select! {
                        () = wake.notified() => {}
                        () = sleep(wait.unwrap_or_default()), if wait.is_some() => {}
                        list = ignoring.next() => {
                            let Some(list) = list else { return };
                            let list: HashSet<String> =
                                list.iter().map(|u| u.to_string()).collect();
                            let mut held = held.lock().unwrap();
                            if held.ignored != list {
                                held.ignored = list;
                                held.typers.unvouch();
                                looked = true;
                            }
                        }
                    }
                    looked |= held.lock().unwrap().look(&health());
                    if looked {
                        changed.send_replace(());
                    }
                }
            }
        });
        Self {
            held,
            changed,
            wake,
            _typing: client.event_handler_drop_guard(typing),
            _messages: client.event_handler_drop_guard(messages),
            _driver: AbortOnDrop::new(driver),
        }
    }

    /// Tells of every change from now on.
    pub(crate) fn subscribe(&self) -> watch::Receiver<()> {
        self.changed.subscribe()
    }

    /// Who the room shows, in its order, or `None` while this run cannot say.
    /// The room is vouched for from now on (see the module).
    pub(crate) fn open(&self, room_id: &str) -> Option<Vec<String>> {
        let mut held = self.held.lock().unwrap();
        held.typers.vouch(room_id, now_ms());
        let shown = held.shown(room_id);
        drop(held);
        // Its time counts from now.
        self.wake.notify_one();
        shown
    }

    /// Who the room shows, in its order, or `None` while this run cannot say.
    pub(crate) fn shown(&self, room_id: &str) -> Option<Vec<String>> {
        self.held.lock().unwrap().shown(room_id)
    }

    /// Who is typing in each room where anyone is, in each room's order,
    /// and the rooms this run can say of while the list is vouched for.
    pub(crate) fn room_list(&self) -> RoomList {
        let held = self.held.lock().unwrap();
        (
            held.typers.typing_rooms(&held.ignored),
            held.typers.list_heard(),
        )
    }

    /// "Drop Typing Status" in a room (see the module).
    pub(crate) fn drop_shown(&self, room_id: &str) {
        if self.held.lock().unwrap().typers.drop_shown(room_id) {
            self.changed.send_replace(());
        }
    }
}

/// When a message the sync brought was sent: how long ago the homeserver
/// said, or else the time it was given.
fn sent_at(raw: &RawEvent, stamped: u64) -> SentAt {
    #[derive(serde::Deserialize)]
    struct Unsigned {
        age: Option<i64>,
    }
    #[derive(serde::Deserialize)]
    struct Aged {
        unsigned: Option<Unsigned>,
    }
    let age = serde_json::from_str::<Aged>(raw.get())
        .ok()
        .and_then(|aged| aged.unsigned?.age);
    match age {
        Some(age) => SentAt::Measured(now_ms().saturating_sub(age.max(0).unsigned_abs())),
        None => SentAt::Stamped(stamped),
    }
}

/// Whether a new event of this kind from someone ends their typing: what
/// they were typing went out. A reaction or a deletion does not.
fn ends_typing(event: &AnySyncMessageLikeEvent) -> bool {
    matches!(
        event,
        AnySyncMessageLikeEvent::RoomMessage(_)
            | AnySyncMessageLikeEvent::RoomEncrypted(_)
            | AnySyncMessageLikeEvent::Sticker(_)
            | AnySyncMessageLikeEvent::PollStart(_)
            | AnySyncMessageLikeEvent::UnstablePollStart(_)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use matrix_sdk::SyncPhase;

    const ROOM: &str = "!room:example.org";
    const OTHER: &str = "!other:example.org";
    const ALICE: &str = "@alice:example.org";
    const BOB: &str = "@bob:example.org";
    const CAROL: &str = "@carol:example.org";
    const T0: u64 = 1_700_000_000_000;

    fn names(user_ids: &[&str]) -> Vec<String> {
        user_ids.iter().map(|u| u.to_string()).collect()
    }

    fn nobody_ignored() -> HashSet<String> {
        HashSet::new()
    }

    /// Who the room shows; nobody for a room this run cannot say of.
    fn shown(typers: &Typers, room: &str) -> Vec<String> {
        typers.shown(room, &nobody_ignored()).unwrap_or_default()
    }

    fn listed(typers: &Typers) -> Vec<(String, Vec<String>)> {
        let mut rooms = typers.typing_rooms(&nobody_ignored());
        rooms.sort();
        rooms
    }

    /// Runs the clock to `to`, expiring on the way as the driver would.
    fn run_to(typers: &mut Typers, to: u64) {
        while let Some(at) = typers.next_expiry().filter(|at| *at <= to) {
            typers.expire(at);
        }
        typers.expire(to);
    }

    #[test]
    fn someone_named_once_stays_shown_without_end() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        for after in [5_000, 5_001, 30_000, 45_000, 120_000, BACKSTOP_MS - 1] {
            run_to(&mut typers, T0 + after);
            assert_eq!(shown(&typers, ROOM), names(&[ALICE]), "{after}");
            assert_eq!(listed(&typers), vec![(ROOM.to_owned(), names(&[ALICE]))]);
        }
    }

    #[test]
    fn a_room_never_heard_of_is_unknown() {
        let typers = Typers::default();
        assert_eq!(typers.shown(ROOM, &nobody_ignored()), None);
        let mut typers = Typers::default();
        typers.typing(ROOM, vec![], T0);
        assert_eq!(typers.shown(ROOM, &nobody_ignored()), Some(vec![]));
    }

    #[test]
    fn the_order_is_kept_through_notices_in_another_order() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        typers.typing(ROOM, names(&[BOB, ALICE]), T0 + 1_000);
        typers.typing(ROOM, names(&[CAROL, BOB, ALICE]), T0 + 2_000);
        assert_eq!(shown(&typers, ROOM), names(&[ALICE, BOB, CAROL]));
        typers.typing(ROOM, names(&[BOB, CAROL, ALICE]), T0 + 3_000);
        assert_eq!(shown(&typers, ROOM), names(&[ALICE, BOB, CAROL]));
        assert_eq!(
            listed(&typers),
            vec![(ROOM.to_owned(), names(&[ALICE, BOB, CAROL]))]
        );
    }

    #[test]
    fn someone_stopping_or_typing_again_keeps_their_place() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE, BOB, CAROL]), T0);
        // Alice stops: she stays first in the room for the moment after.
        typers.typing(ROOM, names(&[BOB, CAROL]), T0 + 1_000);
        assert_eq!(shown(&typers, ROOM), names(&[ALICE, BOB, CAROL]));
        assert_eq!(
            listed(&typers),
            vec![(ROOM.to_owned(), names(&[BOB, CAROL]))]
        );
        // And types again in it: still first.
        typers.typing(ROOM, names(&[CAROL, BOB, ALICE]), T0 + 2_000);
        assert_eq!(shown(&typers, ROOM), names(&[ALICE, BOB, CAROL]));
        // Once gone for good, she comes back last.
        typers.typing(ROOM, names(&[BOB, CAROL]), T0 + 3_000);
        run_to(&mut typers, T0 + 3_000 + STOPPED_SHOWN_MS);
        typers.typing(ROOM, names(&[ALICE, BOB, CAROL]), T0 + 10_000);
        assert_eq!(shown(&typers, ROOM), names(&[BOB, CAROL, ALICE]));
    }

    #[test]
    fn a_message_ends_typing_at_once_in_both() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE, BOB]), T0);
        typers.message(ROOM, ALICE, SentAt::Stamped(T0 + 7_000));
        assert_eq!(shown(&typers, ROOM), names(&[BOB]));
        assert_eq!(listed(&typers), vec![(ROOM.to_owned(), names(&[BOB]))]);
        // The stop that follows does not show her again for a moment.
        typers.typing(ROOM, names(&[BOB]), T0 + 7_200);
        assert_eq!(shown(&typers, ROOM), names(&[BOB]));
    }

    #[test]
    fn a_message_ends_typing_only_of_its_sender_and_room() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        typers.typing(OTHER, names(&[ALICE]), T0);
        typers.message(ROOM, BOB, SentAt::Stamped(T0 + 1_000));
        typers.message(OTHER, ALICE, SentAt::Stamped(T0 + 1_000));
        assert_eq!(shown(&typers, ROOM), names(&[ALICE]));
        assert_eq!(shown(&typers, OTHER), names(&[]));
    }

    #[test]
    fn history_measured_by_the_homeserver_does_not_end_typing_begun_after_it() {
        // A new backend: the room's last messages come again with the
        // notice. Alice's message of 20 seconds ago is history.
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        typers.message(ROOM, ALICE, SentAt::Measured(T0 - 20_000));
        assert_eq!(shown(&typers, ROOM), names(&[ALICE]));
        assert_eq!(listed(&typers), vec![(ROOM.to_owned(), names(&[ALICE]))]);
        // One the sync brought with her notice ends it.
        typers.message(ROOM, ALICE, SentAt::Measured(T0 - 2_000));
        assert_eq!(shown(&typers, ROOM), names(&[]));
    }

    #[test]
    fn history_does_not_end_typing() {
        // A room's last messages come with it into the sync, from long ago.
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        typers.message(ROOM, ALICE, SentAt::Stamped(T0 - 3_600_000));
        assert_eq!(shown(&typers, ROOM), names(&[ALICE]));
        // A message dated a little early by a clock that differs still ends it.
        typers.message(ROOM, ALICE, SentAt::Stamped(T0 - 10_000));
        assert_eq!(shown(&typers, ROOM), names(&[]));
    }

    #[test]
    fn ended_by_a_message_until_left_out_and_named_again() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        typers.message(ROOM, ALICE, SentAt::Stamped(T0 + 1_000));
        // A notice renewed after the message (a homeserver repeating itself)
        // does not show her again.
        typers.typing(ROOM, names(&[ALICE]), T0 + 2_000);
        assert_eq!(shown(&typers, ROOM), names(&[]));
        typers.typing(ROOM, vec![], T0 + 3_000);
        assert_eq!(shown(&typers, ROOM), names(&[]));
        typers.typing(ROOM, names(&[ALICE]), T0 + 4_000);
        assert_eq!(shown(&typers, ROOM), names(&[ALICE]));
    }

    #[test]
    fn dropped_until_named_anew_in_the_room_and_the_list() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE, BOB]), T0);
        typers.typing(ROOM, names(&[BOB]), T0 + 1_000);
        // Bob typing, Alice in the moment after she stopped: both go.
        assert!(typers.drop_shown(ROOM));
        assert_eq!(shown(&typers, ROOM), names(&[]));
        assert_eq!(listed(&typers), vec![]);
        assert!(!typers.drop_shown(ROOM));
        // A room only vouched for shows nobody once dropped.
        typers.vouch(OTHER, T0);
        assert!(typers.drop_shown(OTHER));
        assert_eq!(typers.shown(OTHER, &nobody_ignored()), Some(vec![]));
        assert!(!typers.drop_shown(OTHER));
        // The same notice again, however often, is not a new one.
        typers.typing(ROOM, names(&[BOB]), T0 + 40_000);
        assert_eq!(shown(&typers, ROOM), names(&[]));
        // Someone else who starts shows; Alice, named anew, too.
        typers.typing(ROOM, names(&[BOB, CAROL, ALICE]), T0 + 41_000);
        assert_eq!(shown(&typers, ROOM), names(&[CAROL, ALICE]));
        // Bob shows once the homeserver left him out and named him again.
        typers.typing(ROOM, names(&[CAROL, ALICE]), T0 + 42_000);
        assert_eq!(shown(&typers, ROOM), names(&[CAROL, ALICE]));
        typers.typing(ROOM, names(&[CAROL, ALICE, BOB]), T0 + 43_000);
        assert_eq!(shown(&typers, ROOM), names(&[CAROL, ALICE, BOB]));
    }

    #[test]
    fn someone_no_longer_named_is_held_in_the_room_only() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        run_to(&mut typers, T0 + 45_000);
        typers.typing(ROOM, vec![], T0 + 45_000);
        assert_eq!(shown(&typers, ROOM), names(&[ALICE]));
        assert_eq!(listed(&typers), vec![]);
        assert_eq!(typers.next_expiry(), Some(T0 + 45_000 + STOPPED_SHOWN_MS));
        run_to(&mut typers, T0 + 45_000 + STOPPED_SHOWN_MS - 1);
        assert_eq!(shown(&typers, ROOM), names(&[ALICE]));
        run_to(&mut typers, T0 + 45_000 + STOPPED_SHOWN_MS);
        assert_eq!(shown(&typers, ROOM), names(&[]));
        assert_eq!(typers.next_expiry(), None);
    }

    #[test]
    fn the_hold_ends_early_by_a_message() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        typers.typing(ROOM, vec![], T0 + 10_000);
        typers.message(ROOM, ALICE, SentAt::Stamped(T0 + 10_500));
        assert_eq!(shown(&typers, ROOM), names(&[]));
        assert_eq!(typers.next_expiry(), None);
    }

    #[test]
    fn the_hold_ends_by_typing_again() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        typers.typing(ROOM, vec![], T0 + 10_000);
        typers.typing(ROOM, names(&[ALICE]), T0 + 12_000);
        assert_eq!(shown(&typers, ROOM), names(&[ALICE]));
        assert_eq!(listed(&typers), vec![(ROOM.to_owned(), names(&[ALICE]))]);
        // Not dropped when the hold would have ended.
        run_to(&mut typers, T0 + 20_000);
        assert_eq!(shown(&typers, ROOM), names(&[ALICE]));
    }

    #[test]
    fn ignored_users_are_never_shown() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE, BOB]), T0);
        let ignored: HashSet<String> = names(&[ALICE]).into_iter().collect();
        assert_eq!(typers.shown(ROOM, &ignored), Some(names(&[BOB])));
        assert_eq!(
            typers.typing_rooms(&ignored),
            vec![(ROOM.to_owned(), names(&[BOB]))]
        );
        // No longer ignored and still named: shown again, in her place.
        assert_eq!(shown(&typers, ROOM), names(&[ALICE, BOB]));
    }

    #[test]
    fn the_backstop_ends_a_lost_end_only_long_after_the_last_notice() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        // Any notice for the room counts, also one about someone else.
        typers.typing(ROOM, names(&[ALICE, BOB]), T0 + 300_000);
        run_to(&mut typers, T0 + 300_000 + BACKSTOP_MS - 1);
        assert_eq!(shown(&typers, ROOM), names(&[ALICE, BOB]));
        run_to(&mut typers, T0 + 300_000 + BACKSTOP_MS);
        assert_eq!(typers.shown(ROOM, &nobody_ignored()), Some(vec![]));
        assert_eq!(listed(&typers), vec![]);
        assert!(!typers.anyone());
    }

    #[test]
    fn forgetting_after_a_lost_sync_shows_nobody_until_named_again() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        typers.typing(OTHER, vec![], T0);
        typers.typing(OTHER, names(&[BOB]), T0 + 1);
        typers.typing(OTHER, vec![], T0 + 2);
        assert!(typers.forget());
        assert_eq!(shown(&typers, ROOM), names(&[]));
        assert_eq!(shown(&typers, OTHER), names(&[]));
        assert!(!typers.forget());
        // What the homeserver says next counts again.
        typers.typing(ROOM, names(&[ALICE]), T0 + 120_000);
        assert_eq!(shown(&typers, ROOM), names(&[ALICE]));
    }

    #[test]
    fn a_room_opened_on_a_new_backend_stays_unsaid_until_heard() {
        // The UI keeps what the old backend showed; this one cannot say.
        let mut typers = Typers::default();
        typers.vouch(ROOM, T0);
        assert_eq!(typers.shown(ROOM, &nobody_ignored()), None);
        assert!(typers.anyone());
        // Opened again later: still vouched for since the first time.
        typers.vouch(ROOM, T0 + 60_000);
        assert_eq!(typers.next_expiry(), Some(T0 + NOTICE_LIVES_MS));
        // The homeserver naming her confirms it, with no flash.
        typers.typing(ROOM, names(&[ALICE]), T0 + 50_000);
        assert_eq!(typers.shown(ROOM, &nobody_ignored()), Some(names(&[ALICE])));
        // A room heard of already is not vouched for again.
        typers.vouch(ROOM, T0 + 100_000);
        run_to(&mut typers, T0 + 200_000);
        assert_eq!(typers.shown(ROOM, &nobody_ignored()), Some(names(&[ALICE])));
    }

    #[test]
    fn a_room_vouched_for_ends_after_a_notices_life_or_a_lost_sync() {
        let mut typers = Typers::default();
        typers.vouch(ROOM, T0);
        run_to(&mut typers, T0 + NOTICE_LIVES_MS - 1);
        assert_eq!(typers.shown(ROOM, &nobody_ignored()), None);
        assert!(typers.expire(T0 + NOTICE_LIVES_MS));
        assert_eq!(typers.shown(ROOM, &nobody_ignored()), Some(vec![]));
        assert!(!typers.anyone());
        assert_eq!(typers.next_expiry(), None);

        let mut typers = Typers::default();
        typers.vouch(ROOM, T0);
        assert!(typers.forget());
        assert_eq!(typers.shown(ROOM, &nobody_ignored()), Some(vec![]));
    }

    /// What the UI's store holds once it applied `out`, as the web's keyed
    /// store does: a partial snapshot only adds.
    fn apply(rows: &mut HashMap<String, Vec<String>>, out: Vec<ListOut>) {
        for out in out {
            match out {
                ListOut::Snap { rooms, partial } => {
                    if !partial {
                        rows.clear();
                    }
                    rows.extend(rooms);
                }
                ListOut::Upsert(room, users) => {
                    rows.insert(room, users);
                }
                ListOut::Remove(room) => {
                    rows.remove(&room);
                }
            }
        }
    }

    /// The rows an old backend left: Alice typing in the room, Bob in the
    /// other.
    fn rows_left() -> HashMap<String, Vec<String>> {
        HashMap::from([
            (ROOM.to_owned(), names(&[ALICE])),
            (OTHER.to_owned(), names(&[BOB])),
        ])
    }

    fn next(typers: &Typers, list: &mut ListStream, rows: &mut HashMap<String, Vec<String>>) {
        apply(
            rows,
            list.next(typers.typing_rooms(&nobody_ignored()), typers.list_heard()),
        );
    }

    #[test]
    fn the_room_list_on_a_new_backend_keeps_its_rows_until_a_notices_life() {
        let mut typers = Typers::default();
        typers.vouch_list(T0);
        let mut rows = rows_left();
        let (mut list, out) =
            ListStream::open(typers.typing_rooms(&nobody_ignored()), typers.list_heard());
        apply(&mut rows, out);
        assert_eq!(rows, rows_left());
        assert_eq!(typers.next_expiry(), Some(T0 + NOTICE_LIVES_MS));
        assert!(typers.anyone());
        run_to(&mut typers, T0 + NOTICE_LIVES_MS - 1);
        next(&typers, &mut list, &mut rows);
        assert_eq!(rows, rows_left());
        assert!(typers.expire(T0 + NOTICE_LIVES_MS));
        next(&typers, &mut list, &mut rows);
        assert_eq!(rows, HashMap::new());
        assert!(!typers.anyone());
        // Complete from then on: the homeserver's word goes as before.
        typers.typing(ROOM, names(&[CAROL]), T0 + 70_000);
        next(&typers, &mut list, &mut rows);
        assert_eq!(rows, HashMap::from([(ROOM.to_owned(), names(&[CAROL]))]));
    }

    #[test]
    fn the_room_list_on_a_new_backend_says_each_room_once_heard() {
        let mut typers = Typers::default();
        typers.vouch_list(T0);
        // Heard of before the stream opened: nobody types in the other.
        typers.typing(OTHER, vec![], T0 + 1_000);
        let mut rows = rows_left();
        let (mut list, out) =
            ListStream::open(typers.typing_rooms(&nobody_ignored()), typers.list_heard());
        apply(&mut rows, out);
        assert_eq!(rows, HashMap::from([(ROOM.to_owned(), names(&[ALICE]))]));
        // The room, heard of while vouched for: who types there now, at once.
        typers.typing(ROOM, names(&[ALICE, CAROL]), T0 + 2_000);
        next(&typers, &mut list, &mut rows);
        assert_eq!(
            rows,
            HashMap::from([(ROOM.to_owned(), names(&[ALICE, CAROL]))])
        );
        typers.typing(ROOM, vec![], T0 + 3_000);
        next(&typers, &mut list, &mut rows);
        assert_eq!(rows, HashMap::new());
        // Someone else's room the old backend never showed.
        typers.typing(OTHER, names(&[BOB]), T0 + 4_000);
        next(&typers, &mut list, &mut rows);
        assert_eq!(rows, HashMap::from([(OTHER.to_owned(), names(&[BOB]))]));
        // The end of the vouch changes nothing said already.
        run_to(&mut typers, T0 + NOTICE_LIVES_MS);
        next(&typers, &mut list, &mut rows);
        assert_eq!(rows, HashMap::from([(OTHER.to_owned(), names(&[BOB]))]));
    }

    #[test]
    fn a_heard_room_with_nobody_is_said_once() {
        let mut typers = Typers::default();
        typers.vouch_list(T0);
        let (mut list, _) =
            ListStream::open(typers.typing_rooms(&nobody_ignored()), typers.list_heard());
        typers.typing(ROOM, vec![], T0 + 1_000);
        assert_eq!(
            list.next(typers.typing_rooms(&nobody_ignored()), typers.list_heard()),
            vec![ListOut::Remove(ROOM.to_owned())]
        );
        typers.typing(ROOM, vec![], T0 + 2_000);
        assert_eq!(
            list.next(typers.typing_rooms(&nobody_ignored()), typers.list_heard()),
            vec![]
        );
    }

    #[test]
    fn dropping_in_the_room_ends_its_row_on_a_new_backend() {
        let mut typers = Typers::default();
        typers.vouch_list(T0);
        let mut rows = rows_left();
        let (mut list, out) =
            ListStream::open(typers.typing_rooms(&nobody_ignored()), typers.list_heard());
        apply(&mut rows, out);
        // The room opened (vouched for), then Drop Typing Status.
        typers.vouch(ROOM, T0 + 1_000);
        next(&typers, &mut list, &mut rows);
        assert_eq!(rows, rows_left());
        assert!(typers.drop_shown(ROOM));
        next(&typers, &mut list, &mut rows);
        assert_eq!(rows, HashMap::from([(OTHER.to_owned(), names(&[BOB]))]));
    }

    #[test]
    fn a_lost_sync_or_a_new_ignore_list_ends_every_vouch() {
        for end in [Typers::forget as fn(&mut Typers) -> bool, Typers::unvouch] {
            let mut typers = Typers::default();
            typers.vouch_list(T0);
            typers.vouch(ROOM, T0);
            let mut rows = rows_left();
            let (mut list, out) =
                ListStream::open(typers.typing_rooms(&nobody_ignored()), typers.list_heard());
            apply(&mut rows, out);
            assert!(end(&mut typers));
            next(&typers, &mut list, &mut rows);
            assert_eq!(rows, HashMap::new());
            assert_eq!(typers.shown(ROOM, &nobody_ignored()), Some(vec![]));
            assert!(!typers.anyone());
            assert!(!end(&mut typers));
        }
    }

    #[test]
    fn a_fresh_ui_on_a_new_backend_sees_only_what_is_heard() {
        let mut typers = Typers::default();
        typers.vouch_list(T0);
        typers.typing(ROOM, names(&[ALICE]), T0 + 1_000);
        let mut rows = HashMap::new();
        let (mut list, out) =
            ListStream::open(typers.typing_rooms(&nobody_ignored()), typers.list_heard());
        assert!(matches!(&out[0], ListOut::Snap { partial: true, .. }));
        apply(&mut rows, out);
        assert_eq!(rows, HashMap::from([(ROOM.to_owned(), names(&[ALICE]))]));
        run_to(&mut typers, T0 + NOTICE_LIVES_MS);
        let out = list.next(typers.typing_rooms(&nobody_ignored()), typers.list_heard());
        assert_eq!(
            out,
            vec![ListOut::Snap {
                rooms: vec![(ROOM.to_owned(), names(&[ALICE]))],
                partial: false
            }]
        );
    }

    fn held_with_alice() -> Held {
        let mut held = Held::default();
        held.typers.typing(ROOM, names(&[ALICE]), now_ms());
        held
    }

    fn answered(ago: Duration) -> SyncHealth {
        SyncHealth {
            phase: SyncPhase::Waiting,
            answered: Some(Instant::now() - ago),
            ..Default::default()
        }
    }

    #[test]
    fn a_short_outage_keeps_who_is_typing() {
        let mut held = held_with_alice();
        // Not answered yet in a run just begun, then a long poll's silence,
        // then an outage of a minute.
        assert!(!held.look(&SyncHealth::default()));
        assert!(!held.look(&answered(Duration::from_secs(30))));
        assert!(!held.look(&answered(Duration::from_secs(80))));
        assert_eq!(shown(&held.typers, ROOM), names(&[ALICE]));
    }

    #[test]
    fn a_sync_unanswered_past_a_notices_life_forgets_who_is_typing() {
        let mut held = held_with_alice();
        let silence = Duration::from_millis(QUIET_POLL_MS + NOTICE_LIVES_MS + 1_000);
        assert!(held.look(&answered(silence)));
        assert_eq!(shown(&held.typers, ROOM), names(&[]));
    }

    #[test]
    fn restarts_do_not_reset_the_silence() {
        // Stopped a moment ago, after many restarts in a row: what counts is
        // the last answer, not the latest stop.
        let mut held = held_with_alice();
        let silence = Duration::from_millis(QUIET_POLL_MS + NOTICE_LIVES_MS + 1_000);
        let restarted = SyncHealth {
            phase: SyncPhase::Stopped,
            since: Some(Instant::now() - Duration::from_secs(1)),
            answered: Some(Instant::now() - silence),
            failed: 3,
            ..Default::default()
        };
        assert!(held.look(&restarted));
        assert_eq!(shown(&held.typers, ROOM), names(&[]));
    }

    #[test]
    fn a_run_never_answered_forgets_once_past_a_notices_life() {
        let mut held = held_with_alice();
        held.began = Instant::now() - Duration::from_millis(QUIET_POLL_MS + NOTICE_LIVES_MS + 1);
        assert!(held.look(&SyncHealth::default()));
    }

    #[test]
    fn a_device_that_slept_forgets_who_is_typing() {
        let mut held = held_with_alice();
        // The wall clock ran two minutes further than the monotonic one.
        held.looked = Some((now_ms() - 120_000, Instant::now()));
        assert!(held.look(&SyncHealth::default()));
        assert_eq!(shown(&held.typers, ROOM), names(&[]));
        // What the homeserver says after the wake counts.
        held.typers.typing(ROOM, names(&[ALICE]), now_ms());
        assert!(!held.look(&SyncHealth::default()));
        assert_eq!(shown(&held.typers, ROOM), names(&[ALICE]));
    }

    #[test]
    fn the_sync_counts_as_lost_only_past_a_notices_life() {
        // A short reconnect keeps everything.
        assert!(!sync_lost(0, 0));
        assert!(!sync_lost(QUIET_POLL_MS + NOTICE_LIVES_MS, 0));
        assert!(!sync_lost(0, 2_000));
        assert!(sync_lost(QUIET_POLL_MS + NOTICE_LIVES_MS + 1, 0));
        assert!(sync_lost(0, NOTICE_LIVES_MS + 1));
    }
}
