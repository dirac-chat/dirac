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
//! `m.typing` that ends it comes. They stay ended until an `m.typing` leaves
//! them out (the homeserver heard that they stopped) and a later one names
//! them again.
//!
//! When an `m.typing` stops naming someone, the room itself keeps showing
//! them for [`STOPPED_SHOWN_MS`], so that the line does not vanish just
//! before their message arrives. That message ends it at once, and naming
//! them again makes them typing again. The room list does not show them.
//!
//! An end that never comes cannot leave anyone shown for good:
//! - while the sync cannot bring what the homeserver says, nobody is known to
//!   be typing once that has lasted longer than a notice lives
//!   ([`NOTICE_LIVES_MS`]): the driver in `room.rs` then calls
//!   [`Typers::forget`]. A shorter outage keeps everything, and the
//!   homeserver brings every change since when the sync resumes.
//! - some ends can be missed with no sign of it: a homeserver that restarts
//!   forgets every notice and sends no end (Synapse keeps them only in
//!   memory), and a room that is outside the sync's window while an end is
//!   sent never hears it (Synapse's own comment on its typing extension).
//!   Only a backstop can catch those: a room whose last `m.typing` is
//!   [`BACKSTOP_MS`] old shows nobody. It is far longer than any healthy
//!   sender goes without an `m.typing` for the room: a client stops its
//!   notice when the user pauses for a few seconds, and each stop and start
//!   is an event.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use matrix_sdk::{
    Client, Room, SyncHealth, SyncPhase,
    event_handler::EventHandlerDropGuard,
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

/// See the module: how long after its last `m.typing` a room shows nobody.
pub(crate) const BACKSTOP_MS: u64 = 10 * 60_000;

/// How far before someone was first named a message of theirs may be dated
/// and still end their typing: the clocks of the sender's homeserver and of
/// this device differ. A message from before that is history (the last
/// messages a room brings when it first comes into the sync), not one they
/// just sent.
pub(crate) const CLOCKS_DIFFER_MS: u64 = 30_000;

#[derive(Clone, Debug)]
struct Named {
    user_id: String,
    /// When the current run of `m.typing` naming them began here.
    since: u64,
    /// Ended by a message of theirs while still named.
    ended: bool,
}

#[derive(Clone, Debug)]
struct Stopped {
    user_id: String,
    /// When they were first named in the run that stopped.
    since: u64,
    /// When the room stops showing them.
    until: u64,
}

#[derive(Clone, Debug, Default)]
struct RoomTypers {
    named: Vec<Named>,
    stopped: Vec<Stopped>,
    /// When the last `m.typing` for the room came.
    heard: u64,
}

impl RoomTypers {
    fn is_empty(&self) -> bool {
        self.named.is_empty() && self.stopped.is_empty()
    }
}

/// Who a room shows typing.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Shown {
    /// Named by the homeserver's latest `m.typing`, in its order. The room
    /// list shows these.
    pub typing: Vec<String>,
    /// No longer named, still shown in the room for a moment.
    pub stopped: Vec<String>,
}

/// Who is typing in every room this run heard of, without the account
/// itself. Times are milliseconds since the epoch.
#[derive(Debug, Default)]
pub(crate) struct Typers {
    rooms: HashMap<String, RoomTypers>,
}

impl Typers {
    /// Takes in a room's `m.typing`, which names everyone typing there.
    pub(crate) fn typing(&mut self, room_id: &str, user_ids: Vec<String>, now: u64) {
        let room = self.rooms.entry(room_id.to_owned()).or_default();
        room.heard = now;
        let mut named = Vec::with_capacity(user_ids.len());
        for user_id in user_ids {
            if named.iter().any(|known: &Named| known.user_id == user_id) {
                continue;
            }
            let before = room.named.iter().find(|known| known.user_id == user_id);
            room.stopped.retain(|stopped| stopped.user_id != user_id);
            named.push(match before {
                Some(before) => before.clone(),
                None => Named {
                    user_id,
                    since: now,
                    ended: false,
                },
            });
        }
        for before in room.named.drain(..) {
            if before.ended || named.iter().any(|known| known.user_id == before.user_id) {
                continue;
            }
            room.stopped.push(Stopped {
                user_id: before.user_id,
                since: before.since,
                until: now + STOPPED_SHOWN_MS,
            });
        }
        room.named = named;
    }

    /// Takes in a new message of `sender` in a room, which the sync brought
    /// with its time on the sender's homeserver.
    pub(crate) fn message(&mut self, room_id: &str, sender: &str, sent_at: u64) {
        let Some(room) = self.rooms.get_mut(room_id) else {
            return;
        };
        let after = |since: u64| sent_at + CLOCKS_DIFFER_MS >= since;
        for named in &mut room.named {
            if named.user_id == sender && after(named.since) {
                named.ended = true;
            }
        }
        room.stopped
            .retain(|stopped| stopped.user_id != sender || !after(stopped.since));
    }

    /// Ends what has run its time at `now`. Whether anything changed.
    pub(crate) fn expire(&mut self, now: u64) -> bool {
        let mut changed = false;
        for room in self.rooms.values_mut() {
            if room.is_empty() {
                continue;
            }
            if now.saturating_sub(room.heard) >= BACKSTOP_MS {
                // A long-lost end (see the module).
                *room = RoomTypers {
                    heard: room.heard,
                    ..Default::default()
                };
                changed = true;
                continue;
            }
            let before = room.stopped.len();
            room.stopped.retain(|stopped| stopped.until > now);
            changed |= room.stopped.len() != before;
        }
        changed
    }

    /// Nobody is known to be typing anywhere any more (see the module).
    /// Whether anyone was. The rooms stay known: they show nobody.
    pub(crate) fn forget(&mut self) -> bool {
        let mut changed = false;
        for room in self.rooms.values_mut() {
            changed |= !room.is_empty();
            room.named.clear();
            room.stopped.clear();
        }
        changed
    }

    /// When something next runs its time, if anything will.
    pub(crate) fn next_expiry(&self) -> Option<u64> {
        self.rooms
            .values()
            .filter(|room| !room.is_empty())
            .flat_map(|room| {
                room.stopped
                    .iter()
                    .map(|stopped| stopped.until)
                    .chain([room.heard + BACKSTOP_MS])
            })
            .min()
    }

    /// Whether anyone is shown anywhere.
    pub(crate) fn anyone(&self) -> bool {
        self.rooms.values().any(|room| !room.is_empty())
    }

    /// Who the room shows, or `None` for a room this run heard nothing of.
    pub(crate) fn shown(&self, room_id: &str) -> Option<Shown> {
        let room = self.rooms.get(room_id)?;
        Some(Shown {
            typing: typing_of(room),
            stopped: room
                .stopped
                .iter()
                .map(|stopped| stopped.user_id.clone())
                .collect(),
        })
    }

    /// Who is typing in each room where anyone is, for the room list.
    pub(crate) fn typing_rooms(&self) -> Vec<(String, Vec<String>)> {
        self.rooms
            .iter()
            .map(|(room_id, room)| (room_id.clone(), typing_of(room)))
            .filter(|(_, typing)| !typing.is_empty())
            .collect()
    }
}

fn typing_of(room: &RoomTypers) -> Vec<String> {
    room.named
        .iter()
        .filter(|named| !named.ended)
        .map(|named| named.user_id.clone())
        .collect()
}

/// Whether the sync has been unable to bring what the homeserver says for
/// longer than a notice lives: stopped, overdue, or the device asleep. The
/// times are how long it has been stopped or overdue, and how much longer
/// the wall clock ran than the monotonic one since the last look (a device
/// asleep runs neither its sync nor, on most systems, its monotonic clock).
pub(crate) fn sync_lost(stopped_or_overdue_ms: u64, asleep_ms: u64) -> bool {
    stopped_or_overdue_ms > NOTICE_LIVES_MS || asleep_ms > NOTICE_LIVES_MS
}

/// How often the sync is looked at while anyone is shown.
const LOOK_EVERY: Duration = Duration::from_secs(10);

/// The typers, and when the clocks were last read.
#[derive(Default)]
struct Held {
    typers: Typers,
    /// The wall clock and the monotonic one at the last look.
    looked: Option<(u64, Instant)>,
}

impl Held {
    /// Before anything new is taken in: forgets everyone when the sync could
    /// not bring what the homeserver said for longer than a notice lives.
    /// Whether anything changed.
    fn look(&mut self, health: &SyncHealth) -> bool {
        let (wall, now) = (now_ms(), Instant::now());
        let asleep = self.looked.map_or(0, |(wall_then, then)| {
            let ran = u64::try_from(now.saturating_duration_since(then).as_millis()).unwrap_or(0);
            wall.saturating_sub(wall_then).saturating_sub(ran)
        });
        self.looked = Some((wall, now));
        let lost = match health.phase {
            SyncPhase::Stopped => health
                .since
                .map(|since| now.saturating_duration_since(since)),
            _ => health.overdue(now),
        };
        let lost = lost.map_or(0, |lost| {
            u64::try_from(lost.as_millis()).unwrap_or(u64::MAX)
        });
        let mut changed = self.typers.expire(wall);
        if sync_lost(lost, asleep) {
            changed |= self.typers.forget();
        }
        changed
    }
}

/// The account's [`Typers`], fed by the sync, for as long as it is kept.
pub(crate) struct TypingNow {
    held: Arc<Mutex<Held>>,
    changed: watch::Sender<()>,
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
            move |event: AnySyncMessageLikeEvent, room: Room| {
                if event.sender() != &*own_user_id && ends_typing(&event) {
                    let mut held = held.lock().unwrap();
                    let looked = held.look(&health());
                    let shown = held.typers.shown(room.room_id().as_str());
                    held.typers.message(
                        room.room_id().as_str(),
                        event.sender().as_str(),
                        u64::from(event.origin_server_ts().0),
                    );
                    let ended = held.typers.shown(room.room_id().as_str()) != shown;
                    drop(held);
                    if looked || ended {
                        changed.send_replace(());
                        wake.notify_one();
                    }
                }
                async {}
            }
        });
        let driver = spawn({
            let (held, changed) = (held.clone(), changed.clone());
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
                    tokio::select! {
                        () = wake.notified() => {}
                        () = sleep(wait.unwrap_or_default()), if wait.is_some() => {}
                    }
                    let looked = held.lock().unwrap().look(&health());
                    if looked {
                        changed.send_replace(());
                    }
                }
            }
        });
        Self {
            held,
            changed,
            _typing: client.event_handler_drop_guard(typing),
            _messages: client.event_handler_drop_guard(messages),
            _driver: AbortOnDrop::new(driver),
        }
    }

    /// Tells of every change from now on.
    pub(crate) fn subscribe(&self) -> watch::Receiver<()> {
        self.changed.subscribe()
    }

    /// Who the room shows, or `None` for a room this run heard nothing of.
    pub(crate) fn shown(&self, room_id: &str) -> Option<Shown> {
        self.held.lock().unwrap().typers.shown(room_id)
    }

    /// Who is typing in each room where anyone is.
    pub(crate) fn typing_rooms(&self) -> Vec<(String, Vec<String>)> {
        self.held.lock().unwrap().typers.typing_rooms()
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

    const ROOM: &str = "!room:example.org";
    const OTHER: &str = "!other:example.org";
    const ALICE: &str = "@alice:example.org";
    const BOB: &str = "@bob:example.org";
    const T0: u64 = 1_700_000_000_000;

    fn names(user_ids: &[&str]) -> Vec<String> {
        user_ids.iter().map(|u| u.to_string()).collect()
    }

    fn shown(typers: &Typers, room: &str) -> (Vec<String>, Vec<String>) {
        let shown = typers.shown(room).unwrap_or_default();
        (shown.typing, shown.stopped)
    }

    fn listed(typers: &Typers) -> Vec<(String, Vec<String>)> {
        let mut rooms = typers.typing_rooms();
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
            assert_eq!(shown(&typers, ROOM), (names(&[ALICE]), vec![]), "{after}");
            assert_eq!(listed(&typers), vec![(ROOM.to_owned(), names(&[ALICE]))]);
        }
    }

    #[test]
    fn a_room_never_heard_of_is_unknown() {
        let typers = Typers::default();
        assert_eq!(typers.shown(ROOM), None);
        let mut typers = Typers::default();
        typers.typing(ROOM, vec![], T0);
        assert_eq!(typers.shown(ROOM), Some(Shown::default()));
    }

    #[test]
    fn a_renewed_notice_keeps_its_start_and_order() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        typers.typing(ROOM, names(&[ALICE, BOB]), T0 + 40_000);
        typers.typing(ROOM, names(&[BOB, ALICE]), T0 + 80_000);
        assert_eq!(shown(&typers, ROOM), (names(&[BOB, ALICE]), vec![]));
    }

    #[test]
    fn a_message_ends_typing_at_once_in_both() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE, BOB]), T0);
        typers.message(ROOM, ALICE, T0 + 7_000);
        assert_eq!(shown(&typers, ROOM), (names(&[BOB]), vec![]));
        assert_eq!(listed(&typers), vec![(ROOM.to_owned(), names(&[BOB]))]);
        // The stop that follows does not show her again for a moment.
        typers.typing(ROOM, names(&[BOB]), T0 + 7_200);
        assert_eq!(shown(&typers, ROOM), (names(&[BOB]), vec![]));
    }

    #[test]
    fn a_message_ends_typing_only_of_its_sender_and_room() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        typers.typing(OTHER, names(&[ALICE]), T0);
        typers.message(ROOM, BOB, T0 + 1_000);
        typers.message(OTHER, ALICE, T0 + 1_000);
        assert_eq!(shown(&typers, ROOM), (names(&[ALICE]), vec![]));
        assert_eq!(shown(&typers, OTHER), (vec![], vec![]));
    }

    #[test]
    fn history_does_not_end_typing() {
        // A room's last messages come with it into the sync, from long ago.
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        typers.message(ROOM, ALICE, T0 - 3_600_000);
        assert_eq!(shown(&typers, ROOM), (names(&[ALICE]), vec![]));
        // A message dated a little early by a clock that differs still ends it.
        typers.message(ROOM, ALICE, T0 - 10_000);
        assert_eq!(shown(&typers, ROOM), (vec![], vec![]));
    }

    #[test]
    fn ended_by_a_message_until_left_out_and_named_again() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        typers.message(ROOM, ALICE, T0 + 1_000);
        // A notice renewed after the message (a homeserver repeating itself)
        // does not show her again.
        typers.typing(ROOM, names(&[ALICE]), T0 + 2_000);
        assert_eq!(shown(&typers, ROOM), (vec![], vec![]));
        typers.typing(ROOM, vec![], T0 + 3_000);
        assert_eq!(shown(&typers, ROOM), (vec![], vec![]));
        typers.typing(ROOM, names(&[ALICE]), T0 + 4_000);
        assert_eq!(shown(&typers, ROOM), (names(&[ALICE]), vec![]));
    }

    #[test]
    fn someone_no_longer_named_is_held_in_the_room_only() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        run_to(&mut typers, T0 + 45_000);
        typers.typing(ROOM, vec![], T0 + 45_000);
        assert_eq!(shown(&typers, ROOM), (vec![], names(&[ALICE])));
        assert_eq!(listed(&typers), vec![]);
        assert_eq!(typers.next_expiry(), Some(T0 + 45_000 + STOPPED_SHOWN_MS));
        run_to(&mut typers, T0 + 45_000 + STOPPED_SHOWN_MS - 1);
        assert_eq!(shown(&typers, ROOM), (vec![], names(&[ALICE])));
        run_to(&mut typers, T0 + 45_000 + STOPPED_SHOWN_MS);
        assert_eq!(shown(&typers, ROOM), (vec![], vec![]));
        assert_eq!(typers.next_expiry(), None);
    }

    #[test]
    fn the_hold_ends_early_by_a_message() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        typers.typing(ROOM, vec![], T0 + 10_000);
        typers.message(ROOM, ALICE, T0 + 10_500);
        assert_eq!(shown(&typers, ROOM), (vec![], vec![]));
        assert_eq!(typers.next_expiry(), None);
    }

    #[test]
    fn the_hold_ends_by_typing_again() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        typers.typing(ROOM, vec![], T0 + 10_000);
        typers.typing(ROOM, names(&[ALICE]), T0 + 12_000);
        assert_eq!(shown(&typers, ROOM), (names(&[ALICE]), vec![]));
        assert_eq!(listed(&typers), vec![(ROOM.to_owned(), names(&[ALICE]))]);
        // Not dropped when the hold would have ended.
        run_to(&mut typers, T0 + 20_000);
        assert_eq!(shown(&typers, ROOM), (names(&[ALICE]), vec![]));
    }

    #[test]
    fn the_backstop_ends_a_lost_end_only_long_after_the_last_notice() {
        let mut typers = Typers::default();
        typers.typing(ROOM, names(&[ALICE]), T0);
        // Any notice for the room counts, also one about someone else.
        typers.typing(ROOM, names(&[ALICE, BOB]), T0 + 300_000);
        run_to(&mut typers, T0 + 300_000 + BACKSTOP_MS - 1);
        assert_eq!(shown(&typers, ROOM), (names(&[ALICE, BOB]), vec![]));
        run_to(&mut typers, T0 + 300_000 + BACKSTOP_MS);
        assert_eq!(shown(&typers, ROOM), (vec![], vec![]));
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
        assert_eq!(shown(&typers, ROOM), (vec![], vec![]));
        assert_eq!(shown(&typers, OTHER), (vec![], vec![]));
        assert!(!typers.forget());
        // What the homeserver says next counts again.
        typers.typing(ROOM, names(&[ALICE]), T0 + 120_000);
        assert_eq!(shown(&typers, ROOM), (names(&[ALICE]), vec![]));
    }

    fn held_with_alice() -> Held {
        let mut held = Held::default();
        held.typers.typing(ROOM, names(&[ALICE]), now_ms());
        held
    }

    fn waiting_since(due: Instant) -> SyncHealth {
        SyncHealth {
            phase: SyncPhase::Waiting,
            due: Some(due),
            ..Default::default()
        }
    }

    #[test]
    fn a_short_outage_keeps_who_is_typing() {
        let now = Instant::now();
        let mut held = held_with_alice();
        // Not yet looked at, then answering, then an answer 20 seconds late.
        assert!(!held.look(&SyncHealth::default()));
        assert!(!held.look(&waiting_since(now + Duration::from_secs(5))));
        assert!(!held.look(&waiting_since(now - Duration::from_secs(20))));
        assert_eq!(shown(&held.typers, ROOM), (names(&[ALICE]), vec![]));
    }

    #[test]
    fn a_sync_overdue_past_a_notices_life_forgets_who_is_typing() {
        let mut held = held_with_alice();
        let due = Instant::now() - Duration::from_millis(NOTICE_LIVES_MS + 1_000);
        assert!(held.look(&waiting_since(due)));
        assert_eq!(shown(&held.typers, ROOM), (vec![], vec![]));
    }

    #[test]
    fn a_sync_stopped_past_a_notices_life_forgets_who_is_typing() {
        let mut held = held_with_alice();
        let stopped = |ago: u64| SyncHealth {
            phase: SyncPhase::Stopped,
            since: Some(Instant::now() - Duration::from_millis(ago)),
            ..Default::default()
        };
        assert!(!held.look(&stopped(30_000)));
        assert!(held.look(&stopped(NOTICE_LIVES_MS + 1_000)));
        assert_eq!(shown(&held.typers, ROOM), (vec![], vec![]));
    }

    #[test]
    fn a_device_that_slept_forgets_who_is_typing() {
        let mut held = held_with_alice();
        // The wall clock ran two minutes further than the monotonic one.
        held.looked = Some((now_ms() - 120_000, Instant::now()));
        assert!(held.look(&SyncHealth::default()));
        assert_eq!(shown(&held.typers, ROOM), (vec![], vec![]));
        // What the homeserver says after the wake counts.
        held.typers.typing(ROOM, names(&[ALICE]), now_ms());
        assert!(!held.look(&SyncHealth::default()));
        assert_eq!(shown(&held.typers, ROOM), (names(&[ALICE]), vec![]));
    }

    #[test]
    fn the_sync_counts_as_lost_only_past_a_notices_life() {
        // A short reconnect keeps everything.
        assert!(!sync_lost(0, 0));
        assert!(!sync_lost(NOTICE_LIVES_MS, 0));
        assert!(!sync_lost(0, 2_000));
        assert!(sync_lost(NOTICE_LIVES_MS + 1, 0));
        assert!(sync_lost(0, NOTICE_LIVES_MS + 1));
    }
}
