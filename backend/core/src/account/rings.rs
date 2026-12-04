//! Rings: the calls someone else rings the account for, for the
//! `incomingCalls` stream, and declining them.
//!
//! Element Call rings with an RTC notification of type `ring` when it starts a
//! call in a direct chat. The ring refers to the caller's call membership:
//! it belongs to that call, and to no later one. Only a ring in a direct chat
//! with its sender, the only other member, is taken in, and only while it
//! has not run out, was not declined, is newer than the room's last ring and
//! than the account's last answer there, and its sender has not rung the
//! room too often lately; nothing is done for any other. A ring is live while
//! all of these hold: its lifetime has not run out; the room is still a
//! direct chat with its sender alone; the membership it refers to is in the
//! room's call (who is in a call is `call_members`' one answer); the account
//! is not in that call from any device, and no device of it joined since the
//! ring; nobody of the account's declined it; its sender is not ignored; and
//! the room is not muted. A ring the account answered, declined or that ran
//! out never rings again.
//!
//! Rings come from the events of the syncs after the first, as notifications
//! do (`notifications::announce`), encrypted ones once they can be read. Push
//! rules are not asked: the predefined ones know nothing of these events.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex, Weak},
    time::Duration,
};

use dirac_protocol::{
    BackendError,
    calls::{DeclineParams, IncomingCall},
    rooms::CallIntent,
};
use eyeball::SharedObservable;
use matrix_sdk::{
    RoomState,
    executor::spawn,
    ruma::{
        EventId, MilliSecondsSinceUnixEpoch, OwnedEventId, OwnedRoomId, OwnedUserId, RoomId,
        UserId,
        events::{
            AnySyncTimelineEvent, OriginalSyncMessageLikeEvent,
            rtc::notification::{
                CallIntent as RtcCallIntent, NotificationType, RtcNotificationEventContent,
            },
        },
        serde::Raw,
    },
    sleep::sleep,
};
use serde::Deserialize;
use tokio::sync::Notify;

use super::{Active, call_members, membership::MEMBERSHIP};
use crate::{
    conn::Emitter,
    error::{Context, Result},
};

const RING_TYPES: [&str; 2] = ["org.matrix.msc4075.rtc.notification", "m.rtc.notification"];
const DECLINE_TYPES: [&str; 2] = ["org.matrix.msc4310.rtc.decline", "m.rtc.decline"];

/// How often live rings are checked again: a call joined, ended or declined
/// shows in the room's state, not as an event here.
const RECHECK: Duration = Duration::from_secs(1);

/// The longest a ring rings, whatever lifetime it names, in milliseconds.
/// Also how long a decline is kept: its ring may be read after it.
const MAX_RING_MS: u64 = 120_000;

/// How long a ring waits for its room to show the call, in milliseconds.
/// After that, a room without a call means the call ended: the ring stops,
/// and a call started again there rings anew.
const CALL_GRACE_MS: u64 = 10_000;

/// How many rings one sender may start in one room within `RING_WINDOW_MS`.
const RING_LIMIT: usize = 3;
const RING_WINDOW_MS: u64 = 600_000;

/// A ring as it arrived, live or not.
#[derive(Clone, Debug, PartialEq)]
struct Candidate {
    room_id: OwnedRoomId,
    event_id: OwnedEventId,
    sender: OwnedUserId,
    intent: Option<CallIntent>,
    /// When it stops ringing, in milliseconds since the epoch.
    expires_ts: u64,
    /// When it arrived here, in milliseconds since the epoch.
    seen_ts: u64,
    /// Its place in the room, as the homeserver dated it.
    origin_ts: u64,
    /// The call membership of the caller's that it rings for.
    call: OwnedEventId,
}

#[derive(Default)]
pub(crate) struct Rings {
    candidates: Mutex<Vec<Candidate>>,
    /// The rings the account declined, with when the decline was seen.
    declined: Mutex<HashMap<OwnedEventId, u64>>,
    live: SharedObservable<Vec<IncomingCall>>,
    changed: Notify,
    /// When each sender rang in each room lately.
    rung: Mutex<HashMap<(OwnedRoomId, OwnedUserId), VecDeque<u64>>>,
    /// The rooms being readied for a ring.
    warming: Mutex<HashSet<OwnedRoomId>>,
    /// Per room, the place of its newest ring or of the account's last
    /// answer there, whichever is later, with when it was seen: a ring from
    /// before never rings, also once the ring that came after it is gone.
    floor: Mutex<HashMap<OwnedRoomId, (u64, u64)>>,
}

/// What the live check needs of a ring's room.
struct RoomFacts {
    joined: bool,
    /// Still a direct chat with the ring's sender alone.
    direct: bool,
    /// Who is in the room's call: each device's user and membership event.
    in_call: Vec<(OwnedUserId, Option<OwnedEventId>)>,
    muted: bool,
}

/// What becomes of a ring.
#[derive(Debug, PartialEq)]
enum Verdict {
    Live,
    /// Not ringing now, and kept.
    Quiet,
    /// Never rings again.
    Gone,
}

/// `now` is the time; `shown_by` the time the caller's call has had to show
/// by, which a room being readied holds back.
fn verdict(
    candidate: &Candidate,
    room: Option<&RoomFacts>,
    own: &UserId,
    declined: bool,
    ignored: bool,
    now: u64,
    shown_by: u64,
) -> Verdict {
    if candidate.expires_ts <= now || declined || ignored {
        return Verdict::Gone;
    }
    let Some(room) = room else {
        return Verdict::Gone;
    };
    if !room.direct {
        return Verdict::Gone;
    }
    // Answered on a device of the account's: leaving that call again does
    // not bring the ring back.
    if room.in_call.iter().any(|(user, _)| user == own) {
        return Verdict::Gone;
    }
    // The caller's call: the membership the ring refers to.
    let rings_for = |(user, event): &(OwnedUserId, Option<OwnedEventId>)| {
        *user == candidate.sender && event.as_ref() == Some(&candidate.call)
    };
    if !room.in_call.iter().any(rings_for) {
        // The call may not show yet; once it should, the call is over.
        return if shown_by.saturating_sub(candidate.seen_ts) > CALL_GRACE_MS {
            Verdict::Gone
        } else {
            Verdict::Quiet
        };
    }
    if !room.joined || room.muted {
        return Verdict::Quiet;
    }
    Verdict::Live
}

/// Just enough of an event to tell what it is.
#[derive(Deserialize)]
struct Head {
    #[serde(rename = "type")]
    event_type: String,
    sender: OwnedUserId,
    #[serde(default)]
    origin_server_ts: u64,
}

#[derive(Deserialize)]
struct DeclineContent {
    #[serde(rename = "m.relates_to")]
    relates_to: Reference,
}

#[derive(Deserialize)]
struct Reference {
    event_id: OwnedEventId,
}

impl Rings {
    /// Takes in one event of a room from a live sync, readable. Gives the
    /// sender of a ring taken in: one not seen before, from a sender that
    /// `eligible` accepts.
    pub(crate) fn observe(
        &self,
        own: &UserId,
        room_id: &RoomId,
        raw: &Raw<AnySyncTimelineEvent>,
        eligible: impl Fn(&UserId) -> bool,
        now: u64,
    ) -> Option<OwnedUserId> {
        let Ok(head) = raw.deserialize_as_unchecked::<Head>() else {
            return None;
        };
        if DECLINE_TYPES.contains(&head.event_type.as_str()) {
            // Declined on another device of the account's.
            if head.sender != own {
                return None;
            }
            if let Ok(content) = raw.get_field::<DeclineContent>("content")
                && let Some(content) = content
            {
                self.decline(content.relates_to.event_id);
            }
            return None;
        }
        if head.event_type == MEMBERSHIP {
            // Joined from a device of the account's: the rings there are
            // answered, however soon it leaves again.
            if head.sender == own && joins_call(raw) {
                self.answered(room_id, head.origin_server_ts, now);
            }
            return None;
        }
        if !RING_TYPES.contains(&head.event_type.as_str()) || head.sender == own {
            return None;
        }
        let candidate = candidate(room_id, raw, now)?;
        // Whatever cannot ring is dropped before anything is done for it.
        if candidate.expires_ts <= now
            || self
                .declined
                .lock()
                .unwrap()
                .contains_key(&candidate.event_id)
            || !eligible(&candidate.sender)
        {
            return None;
        }
        let mut candidates = self.candidates.lock().unwrap();
        // An older ring read after a newer one (decrypted late), or after
        // the account answered there, does not ring: also once the newer one
        // is gone.
        if candidates.iter().any(|c| c.event_id == candidate.event_id)
            || self
                .floor
                .lock()
                .unwrap()
                .get(&candidate.room_id)
                .is_some_and(|(floor, _)| candidate.origin_ts <= *floor)
        {
            return None;
        }
        {
            let mut rung = self.rung.lock().unwrap();
            let times = rung
                .entry((candidate.room_id.clone(), candidate.sender.clone()))
                .or_default();
            times.retain(|t| now.saturating_sub(*t) < RING_WINDOW_MS);
            if times.len() >= RING_LIMIT {
                return None;
            }
            times.push_back(now);
        }
        let sender = candidate.sender.clone();
        self.raise_floor(&candidate.room_id, candidate.origin_ts, now);
        // One ring per room, the latest: a call started again rings once.
        candidates.retain(|c| c.room_id != candidate.room_id);
        candidates.push(candidate);
        drop(candidates);
        self.changed.notify_one();
        Some(sender)
    }

    /// Whether a room starts being readied for a ring: not while it is.
    fn start_warming(&self, room_id: &RoomId) -> bool {
        self.warming.lock().unwrap().insert(room_id.to_owned())
    }

    /// A room was readied: the time its call has to show counts from now,
    /// however long readying it took.
    fn warmed(&self, room_id: &RoomId, now: u64) {
        self.warming.lock().unwrap().remove(room_id);
        for candidate in self.candidates.lock().unwrap().iter_mut() {
            if candidate.room_id == room_id {
                candidate.seen_ts = candidate.seen_ts.max(now);
            }
        }
        self.changed.notify_one();
    }

    fn raise_floor(&self, room_id: &RoomId, origin_ts: u64, now: u64) {
        let mut floor = self.floor.lock().unwrap();
        let entry = floor.entry(room_id.to_owned()).or_insert((0, now));
        if origin_ts >= entry.0 {
            *entry = (origin_ts, now);
        }
    }

    /// A device of the account's joined the room's call: what rings there
    /// is answered, and an older ring read later does not ring.
    fn answered(&self, room_id: &RoomId, origin_ts: u64, now: u64) {
        self.raise_floor(room_id, origin_ts, now);
        self.candidates
            .lock()
            .unwrap()
            .retain(|c| !(c.room_id == room_id && c.origin_ts <= origin_ts));
        self.changed.notify_one();
    }

    /// Takes a ring back: its sender is ignored.
    fn forget(&self, room_id: &RoomId, sender: &UserId) {
        self.candidates
            .lock()
            .unwrap()
            .retain(|c| !(c.room_id == room_id && c.sender == sender));
        self.changed.notify_one();
    }

    /// The account declined a ring.
    fn decline(&self, event_id: OwnedEventId) {
        self.declined.lock().unwrap().insert(event_id, now());
        self.changed.notify_one();
    }

    /// Forgets the declines old enough that their rings cannot ring any more,
    /// and the senders that have not rung lately.
    fn forget_old_declines(&self, now: u64) {
        self.declined
            .lock()
            .unwrap()
            .retain(|_, seen| now.saturating_sub(*seen) < MAX_RING_MS);
        self.rung.lock().unwrap().retain(|_, times| {
            times.retain(|t| now.saturating_sub(*t) < RING_WINDOW_MS);
            !times.is_empty()
        });
        // A ring from before a floor this old has run out anyway.
        self.floor
            .lock()
            .unwrap()
            .retain(|_, (_, seen)| now.saturating_sub(*seen) < 2 * MAX_RING_MS);
    }

    /// Works out which rings are live from what their rooms are like, and
    /// forgets the ones that cannot ring again. A ring whose room was not
    /// looked at (it came during the look) waits for the next check; one
    /// whose room is not there (`None`) is gone.
    fn recheck(
        &self,
        own: &UserId,
        facts: &HashMap<(OwnedRoomId, OwnedUserId), Option<RoomFacts>>,
        ignored: &HashSet<OwnedUserId>,
        now: u64,
    ) {
        self.forget_old_declines(now);
        let declined = self.declined.lock().unwrap().clone();
        let warming = self.warming.lock().unwrap().clone();
        let mut candidates = self.candidates.lock().unwrap();
        let mut live = Vec::new();
        candidates.retain(|c| {
            let Some(room) = facts.get(&(c.room_id.clone(), c.sender.clone())) else {
                return true;
            };
            // Its room's call may not show before the room is ready; the
            // ring's own end comes regardless.
            let shown_by = if warming.contains(&c.room_id) {
                now.min(c.seen_ts)
            } else {
                now
            };
            match verdict(
                c,
                room.as_ref(),
                own,
                declined.contains_key(&c.event_id),
                ignored.contains(&c.sender),
                now,
                shown_by,
            ) {
                Verdict::Live => {
                    live.push(c.clone());
                    true
                }
                Verdict::Quiet => true,
                Verdict::Gone => false,
            }
        });
        let live: Vec<IncomingCall> = live
            .iter()
            .map(|c| IncomingCall {
                room_id: c.room_id.to_string(),
                event_id: c.event_id.to_string(),
                sender: c.sender.to_string(),
                intent: c.intent,
                expires_ts: c.expires_ts,
            })
            .collect();
        drop(candidates);
        self.live.set_if_not_eq(live);
    }
}

#[derive(Deserialize)]
struct RingContent {
    #[serde(rename = "m.relates_to")]
    relates_to: Option<Reference>,
}

/// Whether a call membership event joins the room's call, as everyone
/// reading it counts it.
fn joins_call(raw: &Raw<AnySyncTimelineEvent>) -> bool {
    let Ok(event) = raw.deserialize_as_unchecked::<serde_json::Value>() else {
        return false;
    };
    !call_members::call_devices(&[event], |_| true).is_empty()
}

/// What a ring's room is like, for the live check.
async fn room_facts(active: &Active, room_id: &RoomId, sender: &UserId) -> Option<RoomFacts> {
    let room = active.client.get_room(room_id)?;
    // A store that cannot be read says nothing about the call: the ring is
    // not decided on now.
    let in_call = call_members::devices_in(&room)
        .await
        .ok()?
        .into_iter()
        .filter_map(|device| {
            Some((
                OwnedUserId::try_from(device.user_id).ok()?,
                device
                    .event_id
                    .and_then(|id| OwnedEventId::try_from(id).ok()),
            ))
        })
        .collect();
    Some(RoomFacts {
        joined: room.state() == RoomState::Joined,
        direct: one_to_one(&room, sender),
        in_call,
        muted: active
            .rules()
            .room(room_id.as_str())
            .is_some_and(|rule| rule.muted),
    })
}

/// A ring, if the event is one that can ring.
fn candidate(room_id: &RoomId, raw: &Raw<AnySyncTimelineEvent>, now: u64) -> Option<Candidate> {
    let event = raw
        .deserialize_as_unchecked::<OriginalSyncMessageLikeEvent<RtcNotificationEventContent>>()
        .ok()?;
    if event.content.notification_type != NotificationType::Ring {
        return None;
    }
    let intent = match event.content.call_intent {
        Some(RtcCallIntent::Audio) => Some(CallIntent::Audio),
        Some(RtcCallIntent::Video) => Some(CallIntent::Video),
        _ => None,
    };
    let origin: u64 = event.origin_server_ts.get().into();
    let expires_ts: u64 = event
        .content
        .expiration_ts(event.origin_server_ts, None)
        .get()
        .into();
    // A ring is of the call whose membership it names: one that names none
    // rings for nothing.
    let call = raw
        .get_field::<RingContent>("content")
        .ok()
        .flatten()
        .and_then(|content| content.relates_to)
        .map(|reference| reference.event_id)?;
    Some(Candidate {
        call,
        room_id: room_id.to_owned(),
        event_id: event.event_id,
        sender: event.sender,
        intent,
        // Two minutes at most, counted from the homeserver's date and from
        // when it arrived here, whichever comes first: a date in the future
        // does not make it ring longer.
        expires_ts: expires_ts
            .min(origin.saturating_add(MAX_RING_MS))
            .min(now.saturating_add(MAX_RING_MS)),
        seen_ts: now,
        origin_ts: origin,
    })
}

fn now() -> u64 {
    MilliSecondsSinceUnixEpoch::now().get().into()
}

/// Keeps the live rings up to date, for as long as the account runs.
pub(crate) async fn rings_task(active: Weak<Active>, rings: Arc<Rings>) {
    loop {
        {
            let Some(active) = active.upgrade() else {
                return;
            };
            let rooms: HashSet<(OwnedRoomId, OwnedUserId)> = rings
                .candidates
                .lock()
                .unwrap()
                .iter()
                .map(|c| (c.room_id.clone(), c.sender.clone()))
                .collect();
            let mut ignored = HashSet::new();
            let mut facts = HashMap::new();
            for (room_id, sender) in rooms {
                if active.client.is_user_ignored(&sender).await {
                    ignored.insert(sender.clone());
                }
                let found = room_facts(&active, &room_id, &sender).await;
                facts.insert((room_id, sender), found);
            }
            rings.recheck(&active.user_id, &facts, &ignored, now());
        }
        // A change that came during the check left a permit: nothing is missed.
        if rings.candidates.lock().unwrap().is_empty() {
            rings.changed.notified().await;
        } else {
            tokio::select! {
                () = rings.changed.notified() => {}
                () = sleep(RECHECK) => {}
            }
        }
    }
}

impl Active {
    pub(super) async fn incoming_calls_stream(&self, emitter: &Emitter) -> Result<()> {
        let mut live = self.rings.live.subscribe_reset();
        emitter.snap(&self.rings.live.get());
        while let Some(rings) = live.next().await {
            emitter.snap(&rings);
        }
        Ok(())
    }

    /// Declines a ring: the caller's device stops ringing, and so does
    /// every device of the account's.
    pub(super) async fn call_decline(&self, params: DeclineParams) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let event_id = <&EventId>::try_from(params.event_id.as_str())
            .map_err(|e| BackendError::bad_request(format!("event ID: {e}")))?;
        let content = room
            .make_decline_call_event(event_id)
            .await
            .map_err(|e| BackendError::bad_request(e.to_string()))?;
        // The ring stops once the homeserver has the decline: until then
        // the caller and the account's other devices go on ringing, so this
        // one does too.
        room.send(content).await.context("sending the decline")?;
        self.rings.decline(event_id.to_owned());
        Ok(())
    }
}

/// Tells the rings of an event of a live sync. A room that starts ringing
/// is readied, as one about to be opened: building its timeline subscribes
/// to it, and only a subscribed room is sure to have the call memberships
/// that came with the ring (a room list entry carries the latest event
/// alone, and Continuwuity sends no state for what that left out).
///
/// Only a direct chat with the sender, its only other member, that is not
/// muted can ring. Readying is done once per room at a time.
pub(crate) fn observe(active: &Arc<Active>, room_id: &RoomId, raw: &Raw<AnySyncTimelineEvent>) {
    let Some(room) = active.client.get_room(room_id) else {
        return;
    };
    let muted = active
        .rules()
        .room(room_id.as_str())
        .is_some_and(|rule| rule.muted);
    let eligible =
        |sender: &UserId| !muted && room.state() == RoomState::Joined && one_to_one(&room, sender);
    let Some(sender) = active
        .rings
        .observe(&active.user_id, room_id, raw, eligible, now())
    else {
        return;
    };
    if !active.rings.start_warming(room_id) {
        return;
    }
    let active = active.clone();
    let room_id = room_id.to_owned();
    spawn(async move {
        if active.client.is_user_ignored(&sender).await {
            active.rings.forget(&room_id, &sender);
        } else {
            active.warm_quietly(room_id.as_str(), false).await;
        }
        active.rings.warmed(&room_id, now());
    });
}

/// Whether the room is a direct chat with the sender alone.
fn one_to_one(room: &matrix_sdk::Room, sender: &UserId) -> bool {
    room.joined_members_count() <= 2
        && room
            .direct_targets()
            .iter()
            .any(|target| target.as_user_id() == Some(sender))
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::owned_room_id;
    use serde_json::json;

    use super::*;

    /// The clock of the tests, a moment after the rings they make.
    const NOW: u64 = 2_000;

    fn raw(value: serde_json::Value) -> Raw<AnySyncTimelineEvent> {
        Raw::new(&value).unwrap().cast_unchecked()
    }

    fn ring(
        event_id: &str,
        sender: &str,
        kind: &str,
        sender_ts: u64,
        origin: u64,
    ) -> serde_json::Value {
        json!({
            "type": "org.matrix.msc4075.rtc.notification",
            "event_id": event_id,
            "sender": sender,
            "origin_server_ts": origin,
            "content": {
                "sender_ts": sender_ts,
                "lifetime": 30000,
                "notification_type": kind,
                "m.mentions": { "user_ids": [], "room": true },
                "m.call.intent": "audio",
                "m.relates_to": { "rel_type": "m.reference", "event_id": "$call" },
            },
        })
    }

    #[test]
    fn a_ring_from_someone_else_is_a_candidate_until_it_runs_out() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        rings.observe(
            me,
            &room,
            &raw(ring("$a", "@friend:example.org", "ring", 1_000, 1_500)),
            |_| true,
            2_000,
        );
        let candidates = rings.candidates.lock().unwrap().clone();
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].expires_ts, 31_000);
        assert_eq!(candidates[0].intent, Some(CallIntent::Audio));
    }

    #[test]
    fn own_rings_group_notifications_and_repeats_are_not_candidates() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        rings.observe(
            me,
            &room,
            &raw(ring("$a", "@me:example.org", "ring", 1_000, 1_000)),
            |_| true,
            NOW,
        );
        rings.observe(
            me,
            &room,
            &raw(ring(
                "$b",
                "@friend:example.org",
                "notification",
                1_000,
                1_000,
            )),
            |_| true,
            NOW,
        );
        rings.observe(
            me,
            &room,
            &raw(ring("$c", "@friend:example.org", "ring", 1_000, 1_000)),
            |_| true,
            NOW,
        );
        rings.observe(
            me,
            &room,
            &raw(ring("$c", "@friend:example.org", "ring", 1_000, 1_000)),
            |_| true,
            NOW,
        );
        assert_eq!(rings.candidates.lock().unwrap().len(), 1);
    }

    #[test]
    fn a_call_started_again_rings_once() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let other = owned_room_id!("!hall:example.org");
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        rings.observe(
            me,
            &room,
            &raw(ring("$a", "@friend:example.org", "ring", 1_000, 1_000)),
            |_| true,
            NOW,
        );
        rings.observe(
            me,
            &other,
            &raw(ring("$b", "@friend:example.org", "ring", 1_000, 1_000)),
            |_| true,
            NOW,
        );
        rings.observe(
            me,
            &room,
            &raw(ring("$c", "@friend:example.org", "ring", 5_000, 5_000)),
            |_| true,
            NOW,
        );
        let ids: Vec<String> = rings
            .candidates
            .lock()
            .unwrap()
            .iter()
            .map(|c| c.event_id.to_string())
            .collect();
        assert_eq!(ids, ["$b", "$c"]);
    }

    #[test]
    fn a_ring_rings_two_minutes_at_most() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        let mut long = ring("$a", "@friend:example.org", "ring", 1_000, 1_000);
        long["content"]["lifetime"] = json!(86_400_000);
        rings.observe(me, &room, &raw(long), |_| true, NOW);
        assert_eq!(rings.candidates.lock().unwrap()[0].expires_ts, 121_000);
    }

    #[test]
    fn a_decline_is_kept_for_a_ring_read_after_it() {
        let rings = Rings::default();
        rings.decline(OwnedEventId::try_from("$late").unwrap());
        let seen = rings.declined.lock().unwrap()[<&EventId>::try_from("$late").unwrap()];
        rings.forget_old_declines(seen + MAX_RING_MS - 1);
        assert_eq!(rings.declined.lock().unwrap().len(), 1);
        rings.forget_old_declines(seen + MAX_RING_MS);
        assert!(rings.declined.lock().unwrap().is_empty());
    }

    #[test]
    fn a_sender_clock_far_off_counts_from_the_homeservers_time() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        rings.observe(
            me,
            &room,
            &raw(ring("$a", "@friend:example.org", "ring", 1_000, 100_000)),
            |_| true,
            100_500,
        );
        assert_eq!(rings.candidates.lock().unwrap()[0].expires_ts, 130_000);
    }

    #[test]
    fn a_decline_from_another_device_of_ours_counts_and_one_from_others_does_not() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        let decline = |sender: &str, target: &str| {
            raw(json!({
                "type": "org.matrix.msc4310.rtc.decline",
                "event_id": "$d",
                "sender": sender,
                "origin_server_ts": 1,
                "content": { "m.relates_to": { "rel_type": "m.reference", "event_id": target } },
            }))
        };
        rings.observe(
            me,
            &room,
            &decline("@friend:example.org", "$x"),
            |_| true,
            NOW,
        );
        assert!(rings.declined.lock().unwrap().is_empty());
        rings.observe(me, &room, &decline("@me:example.org", "$y"), |_| true, NOW);
        assert!(
            rings
                .declined
                .lock()
                .unwrap()
                .contains_key(<&EventId>::try_from("$y").unwrap())
        );
    }

    fn observe(rings: &Rings, room: &RoomId, event: serde_json::Value, now: u64) -> bool {
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        rings
            .observe(me, room, &raw(event), |_| true, now)
            .is_some()
    }

    #[test]
    fn rings_that_cannot_ring_are_dropped_before_anything_is_done() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        let friend = "@friend:example.org";
        // Run out.
        assert!(!observe(
            &rings,
            &room,
            ring("$old", friend, "ring", 1_000, 1_000),
            500_000
        ));
        // Declined first.
        rings.decline(OwnedEventId::try_from("$declined").unwrap());
        assert!(!observe(
            &rings,
            &room,
            ring("$declined", friend, "ring", 1_000, 1_000),
            NOW
        ));
        // Not a direct chat with its sender.
        let event = raw(ring(
            "$group",
            "@stranger:example.org",
            "ring",
            1_000,
            1_000,
        ));
        assert!(rings.observe(me, &room, &event, |_| false, NOW).is_none());
        assert!(rings.candidates.lock().unwrap().is_empty());
    }

    #[test]
    fn a_date_in_the_future_does_not_make_a_ring_longer() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let far = NOW + 86_400_000;
        assert!(observe(
            &rings,
            &room,
            ring("$a", "@friend:example.org", "ring", far, far),
            NOW
        ));
        assert_eq!(
            rings.candidates.lock().unwrap()[0].expires_ts,
            NOW + MAX_RING_MS
        );
    }

    #[test]
    fn an_older_ring_read_late_does_not_take_the_place_of_a_newer_one() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let friend = "@friend:example.org";
        assert!(observe(
            &rings,
            &room,
            ring("$new", friend, "ring", 1_500, 1_500),
            NOW
        ));
        assert!(!observe(
            &rings,
            &room,
            ring("$old", friend, "ring", 1_000, 1_000),
            NOW
        ));
        assert_eq!(
            rings.candidates.lock().unwrap()[0].event_id.as_str(),
            "$new"
        );
    }

    #[test]
    fn a_sender_rings_a_room_a_few_times_at_most() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let friend = "@friend:example.org";
        for i in 0..RING_LIMIT as u64 {
            let event = ring(&format!("$r{i}"), friend, "ring", 1_000 + i, 1_000 + i);
            assert!(observe(&rings, &room, event, NOW));
        }
        assert!(!observe(
            &rings,
            &room,
            ring("$more", friend, "ring", 1_900, 1_900),
            NOW
        ));
        // Another room, or later, rings again.
        let other = owned_room_id!("!hall:example.org");
        assert!(observe(
            &rings,
            &other,
            ring("$there", friend, "ring", 1_900, 1_900),
            NOW
        ));
        let later = NOW + RING_WINDOW_MS;
        assert!(observe(
            &rings,
            &room,
            ring("$later", friend, "ring", later, later),
            later
        ));
    }

    #[test]
    fn a_ring_lives_while_its_caller_is_in_the_call_and_never_returns_once_answered() {
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        let friend = matrix_sdk::ruma::owned_user_id!("@friend:example.org");
        let someone = matrix_sdk::ruma::owned_user_id!("@someone:example.org");
        let candidate = Candidate {
            room_id: owned_room_id!("!den:example.org"),
            event_id: OwnedEventId::try_from("$a").unwrap(),
            sender: friend.clone(),
            intent: None,
            expires_ts: 60_000,
            seen_ts: 1_000,
            origin_ts: 1_000,
            call: OwnedEventId::try_from("$call").unwrap(),
        };
        let call = Some(OwnedEventId::try_from("$call").unwrap());
        let facts = |in_call: Vec<(OwnedUserId, Option<OwnedEventId>)>, muted: bool| RoomFacts {
            joined: true,
            direct: true,
            in_call,
            muted,
        };
        let check = |facts: RoomFacts, ignored: bool, now: u64| {
            verdict(&candidate, Some(&facts), me, false, ignored, now, now)
        };
        let caller = || vec![(friend.clone(), call.clone())];
        assert_eq!(check(facts(caller(), false), false, 2_000), Verdict::Live);
        assert_eq!(check(facts(caller(), true), false, 2_000), Verdict::Quiet);
        assert_eq!(check(facts(caller(), false), true, 2_000), Verdict::Gone);
        // Someone else's call in the room, not the caller's.
        let other = || vec![(someone.clone(), None)];
        assert_eq!(check(facts(other(), false), false, 2_000), Verdict::Quiet);
        assert_eq!(check(facts(other(), false), false, 20_000), Verdict::Gone);
        // Answered here or on another device: gone for good.
        let mut answered = caller();
        answered.push((me.to_owned(), None));
        assert_eq!(check(facts(answered, false), false, 2_000), Verdict::Gone);
        assert_eq!(
            check(facts(Vec::new(), false), false, 70_000),
            Verdict::Gone
        );
    }

    #[test]
    fn a_ring_belongs_to_the_call_it_refers_to_in_a_direct_chat() {
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        let friend = matrix_sdk::ruma::owned_user_id!("@friend:example.org");
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let mut event = ring("$a", friend.as_str(), "ring", 1_000, 1_000);
        event["content"]["m.relates_to"] =
            json!({ "rel_type": "m.reference", "event_id": "$call" });
        assert!(observe(&rings, &room, event, NOW));
        let candidate = rings.candidates.lock().unwrap()[0].clone();
        assert_eq!(candidate.call.as_str(), "$call");
        // A ring that names no call, or names it wrongly, rings for none.
        let mut unnamed = ring("$b", friend.as_str(), "ring", 1_000, 1_000);
        unnamed["content"]
            .as_object_mut()
            .unwrap()
            .remove("m.relates_to");
        let mut broken = ring("$c", friend.as_str(), "ring", 1_000, 1_000);
        broken["content"]["m.relates_to"] = json!({ "rel_type": "m.reference" });
        let other = owned_room_id!("!other:example.org");
        assert!(!observe(&rings, &other, unnamed, NOW));
        assert!(!observe(&rings, &other, broken, NOW));
        let facts = |call: &str, direct: bool| RoomFacts {
            joined: true,
            direct,
            in_call: vec![(friend.clone(), Some(OwnedEventId::try_from(call).unwrap()))],
            muted: false,
        };
        let check = |facts: RoomFacts, now: u64| {
            verdict(&candidate, Some(&facts), me, false, false, now, now)
        };
        assert_eq!(check(facts("$call", true), NOW), Verdict::Live);
        // The caller ended that call and started another: not this ring's.
        assert_eq!(check(facts("$later", true), NOW), Verdict::Quiet);
        assert_eq!(
            check(facts("$later", true), NOW + CALL_GRACE_MS + 1),
            Verdict::Gone
        );
        // The room is no direct chat any more (someone else joined it).
        assert_eq!(check(facts("$call", false), NOW), Verdict::Gone);
    }

    #[test]
    fn a_device_of_the_account_joining_answers_the_ring_for_good() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        let friend = "@friend:example.org";
        assert!(observe(
            &rings,
            &room,
            ring("$a", friend, "ring", 1_000, 1_000),
            NOW
        ));
        // Joined and left again before any recheck saw it.
        let joined = json!({
            "type": MEMBERSHIP,
            "event_id": "$joined",
            "sender": me.as_str(),
            "state_key": format!("_{me}_PHONE_m.call"),
            "origin_server_ts": MilliSecondsSinceUnixEpoch::now().get(),
            "content": {
                "application": "m.call", "call_id": "", "scope": "m.room",
                "device_id": "PHONE", "expires": 14_400_000,
                "focus_active": { "type": "livekit", "focus_selection": "multi_sfu" },
                "foci_preferred": [],
            },
        });
        rings.observe(me, &room, &raw(joined), |_| true, NOW);
        assert!(rings.candidates.lock().unwrap().is_empty());
        // An earlier ring read late does not ring either.
        assert!(!observe(
            &rings,
            &room,
            ring("$early", friend, "ring", 900, 900),
            NOW
        ));
    }

    #[test]
    fn an_older_ring_read_after_the_newer_one_is_gone_does_not_ring() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        let friend = "@friend:example.org";
        assert!(observe(
            &rings,
            &room,
            ring("$new", friend, "ring", 1_500, 1_500),
            NOW
        ));
        // The newer ring stops (its room is gone).
        let gone = HashMap::from([(
            (
                room.clone(),
                matrix_sdk::ruma::owned_user_id!("@friend:example.org"),
            ),
            None,
        )]);
        rings.recheck(me, &gone, &HashSet::new(), NOW);
        assert!(rings.candidates.lock().unwrap().is_empty());
        assert!(!observe(
            &rings,
            &room,
            ring("$old", friend, "ring", 1_000, 1_000),
            NOW
        ));
    }

    #[test]
    fn a_room_is_readied_once_at_a_time_and_its_call_has_time_to_show_after() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        assert!(rings.start_warming(&room));
        assert!(!rings.start_warming(&room), "not twice at once");
        assert!(observe(
            &rings,
            &room,
            ring("$a", "@friend:example.org", "ring", 1_000, 1_000),
            NOW
        ));
        // Readying takes longer than the call has to show: the ring waits.
        let late = NOW + CALL_GRACE_MS + 5_000;
        let facts = HashMap::from([(
            (
                room.clone(),
                matrix_sdk::ruma::owned_user_id!("@friend:example.org"),
            ),
            Some(RoomFacts {
                joined: true,
                direct: true,
                in_call: Vec::new(),
                muted: false,
            }),
        )]);
        rings.recheck(me, &facts, &HashSet::new(), late);
        assert_eq!(rings.candidates.lock().unwrap().len(), 1);
        rings.warmed(&room, late);
        rings.recheck(me, &facts, &HashSet::new(), late + 1_000);
        assert_eq!(
            rings.candidates.lock().unwrap().len(),
            1,
            "time from when it is ready"
        );
        rings.recheck(me, &facts, &HashSet::new(), late + CALL_GRACE_MS + 1);
        assert!(rings.candidates.lock().unwrap().is_empty());
        assert!(rings.start_warming(&room), "readied again later");
    }

    #[test]
    fn readying_a_room_never_holds_a_ring_past_its_end() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        let friend = matrix_sdk::ruma::owned_user_id!("@friend:example.org");
        assert!(rings.start_warming(&room));
        assert!(observe(
            &rings,
            &room,
            ring("$a", friend.as_str(), "ring", NOW, NOW),
            NOW
        ));
        // The caller is in the call, and readying the room never ends.
        let facts = HashMap::from([(
            (room.clone(), friend.clone()),
            Some(RoomFacts {
                joined: true,
                direct: true,
                in_call: vec![(friend, Some(OwnedEventId::try_from("$call").unwrap()))],
                muted: false,
            }),
        )]);
        rings.recheck(me, &facts, &HashSet::new(), NOW + 1_000);
        assert_eq!(rings.live.get().len(), 1);
        rings.recheck(me, &facts, &HashSet::new(), NOW + MAX_RING_MS);
        assert!(rings.live.get().is_empty());
        assert!(rings.candidates.lock().unwrap().is_empty());
    }

    #[test]
    fn a_ring_that_came_while_its_room_was_looked_at_waits_for_the_next_look() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        assert!(observe(
            &rings,
            &room,
            ring("$a", "@friend:example.org", "ring", NOW, NOW),
            NOW
        ));
        // A look that began before it came knows nothing of its room.
        rings.recheck(me, &HashMap::new(), &HashSet::new(), NOW + 1_000);
        assert_eq!(rings.candidates.lock().unwrap().len(), 1);
    }
}
