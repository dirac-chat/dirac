//! Rings: the calls someone else rings the account for, for the
//! `incomingCalls` stream, and declining them.
//!
//! Element Call rings with an RTC notification of type `ring` when it starts a
//! call in a direct chat. Only a ring in a direct chat with its sender, the
//! only other member, is taken in, and only while it has not run out, was
//! not declined, is not older than the room's ring, and its sender has not
//! rung the room too often lately; nothing is done for any other. A ring is
//! live while all of these hold: its lifetime has not run out; its sender is
//! in the room's call; the account is not in that call from any device;
//! nobody of the account's declined it; its sender is not ignored; and the
//! room is not muted. A ring the account answered, declined or that ran out
//! never rings again.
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

use super::Active;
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
}

/// What the live check needs of a ring's room.
struct RoomFacts {
    joined: bool,
    has_call: bool,
    participants: Vec<OwnedUserId>,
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

fn verdict(
    candidate: &Candidate,
    room: Option<&RoomFacts>,
    own: &UserId,
    declined: bool,
    ignored: bool,
    now: u64,
) -> Verdict {
    if candidate.expires_ts <= now || declined || ignored {
        return Verdict::Gone;
    }
    let Some(room) = room else {
        return Verdict::Gone;
    };
    // Answered on a device of the account's: leaving that call again does
    // not bring the ring back.
    if room.participants.iter().any(|user| user == own) {
        return Verdict::Gone;
    }
    if !room.has_call || !room.participants.contains(&candidate.sender) {
        // The call may not show yet; once it should, the call is over.
        return if now.saturating_sub(candidate.seen_ts) > CALL_GRACE_MS {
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
        if candidates.iter().any(|c| {
            c.event_id == candidate.event_id
                // An older ring read after a newer one (decrypted late) does
                // not take its place.
                || (c.room_id == candidate.room_id && c.origin_ts > candidate.origin_ts)
        }) {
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
        // One ring per room, the latest: a call started again rings once.
        candidates.retain(|c| c.room_id != candidate.room_id);
        candidates.push(candidate);
        drop(candidates);
        self.changed.notify_one();
        Some(sender)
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
    }

    /// Works out which rings are live, and forgets the ones that cannot
    /// ring again.
    fn recheck(&self, active: &Active, ignored: &HashSet<OwnedUserId>, now: u64) {
        let rules = active.rules();
        self.forget_old_declines(now);
        let declined = self.declined.lock().unwrap().clone();
        let mut candidates = self.candidates.lock().unwrap();
        let mut live = Vec::new();
        candidates.retain(|c| {
            let facts = active.client.get_room(&c.room_id).map(|room| RoomFacts {
                joined: room.state() == RoomState::Joined,
                has_call: room.has_active_room_call(),
                participants: room.active_room_call_participants(),
                muted: rules
                    .room(c.room_id.as_str())
                    .is_some_and(|rule| rule.muted),
            });
            match verdict(
                c,
                facts.as_ref(),
                &active.user_id,
                declined.contains_key(&c.event_id),
                ignored.contains(&c.sender),
                now,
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
    Some(Candidate {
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
            let senders: HashSet<OwnedUserId> = rings
                .candidates
                .lock()
                .unwrap()
                .iter()
                .map(|c| c.sender.clone())
                .collect();
            let mut ignored = HashSet::new();
            for sender in senders {
                if active.client.is_user_ignored(&sender).await {
                    ignored.insert(sender);
                }
            }
            rings.recheck(&active, &ignored, now());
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
    if !active
        .rings
        .warming
        .lock()
        .unwrap()
        .insert(room_id.to_owned())
    {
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
        active.rings.warming.lock().unwrap().remove(&room_id);
        active.rings.changed.notify_one();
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
        };
        let facts = |participants: Vec<OwnedUserId>, muted: bool| RoomFacts {
            joined: true,
            has_call: !participants.is_empty(),
            participants,
            muted,
        };
        let check = |facts: RoomFacts, ignored: bool, now: u64| {
            verdict(&candidate, Some(&facts), me, false, ignored, now)
        };
        assert_eq!(
            check(facts(vec![friend.clone()], false), false, 2_000),
            Verdict::Live
        );
        assert_eq!(
            check(facts(vec![friend.clone()], true), false, 2_000),
            Verdict::Quiet
        );
        assert_eq!(
            check(facts(vec![friend.clone()], false), true, 2_000),
            Verdict::Gone
        );
        // Someone else's call in the room, not the caller's.
        assert_eq!(
            check(facts(vec![someone.clone()], false), false, 2_000),
            Verdict::Quiet
        );
        assert_eq!(
            check(facts(vec![someone], false), false, 20_000),
            Verdict::Gone
        );
        // Answered here or on another device: gone for good.
        let answered = facts(vec![friend, me.to_owned()], false);
        assert_eq!(check(answered, false, 2_000), Verdict::Gone);
        assert_eq!(
            check(facts(Vec::new(), false), false, 70_000),
            Verdict::Gone
        );
    }
}
