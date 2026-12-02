//! Rings: the calls someone else rings the account for, for the
//! `incomingCalls` stream, and declining them.
//!
//! Element Call rings with an RTC notification of type `ring` when it starts a
//! call in a direct chat. A ring is live while all of these hold: it is from
//! someone else; its lifetime has not run out; the room has a call going on;
//! the account is not in that call from any device; nobody of the account's
//! declined it; and the room is not muted. It ends when any stops holding.
//!
//! Rings come from the events of the syncs after the first, as notifications
//! do (`notifications::announce`), encrypted ones once they can be read. Push
//! rules are not asked: the predefined ones know nothing of these events.

use std::{
    collections::HashMap,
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
}

#[derive(Default)]
pub(crate) struct Rings {
    candidates: Mutex<Vec<Candidate>>,
    /// The rings the account declined, with when the decline was seen.
    declined: Mutex<HashMap<OwnedEventId, u64>>,
    live: SharedObservable<Vec<IncomingCall>>,
    changed: Notify,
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
    /// Takes in one event of a room from a live sync, readable. Says
    /// whether it is a ring not seen before.
    pub(crate) fn observe(
        &self,
        own: &UserId,
        room_id: &RoomId,
        raw: &Raw<AnySyncTimelineEvent>,
    ) -> bool {
        let Ok(head) = raw.deserialize_as_unchecked::<Head>() else {
            return false;
        };
        if DECLINE_TYPES.contains(&head.event_type.as_str()) {
            // Declined on another device of the account's.
            if head.sender != own {
                return false;
            }
            if let Ok(content) = raw.get_field::<DeclineContent>("content")
                && let Some(content) = content
            {
                self.decline(content.relates_to.event_id);
            }
            return false;
        }
        if !RING_TYPES.contains(&head.event_type.as_str()) || head.sender == own {
            return false;
        }
        let Some(candidate) = candidate(room_id, raw, now()) else {
            return false;
        };
        let mut candidates = self.candidates.lock().unwrap();
        if candidates.iter().any(|c| c.event_id == candidate.event_id) {
            return false;
        }
        // One ring per room, the latest: a call started again rings once.
        candidates.retain(|c| c.room_id != candidate.room_id);
        candidates.push(candidate);
        drop(candidates);
        self.changed.notify_one();
        true
    }

    /// The account declined a ring.
    fn decline(&self, event_id: OwnedEventId) {
        self.declined.lock().unwrap().insert(event_id, now());
        self.changed.notify_one();
    }

    /// Forgets the declines old enough that their rings cannot ring any more.
    fn forget_old_declines(&self, now: u64) {
        self.declined
            .lock()
            .unwrap()
            .retain(|_, seen| now.saturating_sub(*seen) < MAX_RING_MS);
    }

    /// Works out which rings are live, and forgets the ones that ran out.
    fn recheck(&self, active: &Active, now: u64) {
        let rules = active.rules();
        self.forget_old_declines(now);
        let declined = self.declined.lock().unwrap().clone();
        let mut candidates = self.candidates.lock().unwrap();
        candidates.retain(|c| {
            let ended = now.saturating_sub(c.seen_ts) > CALL_GRACE_MS
                && !active
                    .client
                    .get_room(&c.room_id)
                    .is_some_and(|room| room.has_active_room_call());
            c.expires_ts > now && !declined.contains_key(&c.event_id) && !ended
        });
        let live: Vec<IncomingCall> = candidates
            .iter()
            .filter(|c| {
                let Some(room) = active.client.get_room(&c.room_id) else {
                    return false;
                };
                room.state() == RoomState::Joined
                    && room.has_active_room_call()
                    && !room
                        .active_room_call_participants()
                        .iter()
                        .any(|user| user == &active.user_id)
                    && !rules
                        .room(c.room_id.as_str())
                        .is_some_and(|rule| rule.muted)
            })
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
        expires_ts: expires_ts.min(origin.saturating_add(MAX_RING_MS)),
        seen_ts: now,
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
            rings.recheck(&active, now());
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
        // Stops ringing here at once, whatever the homeserver takes.
        self.rings.decline(event_id.to_owned());
        room.send(content).await.context("sending the decline")?;
        Ok(())
    }
}

/// Tells the rings of an event of a live sync. A room that starts ringing
/// is readied, as one about to be opened: building its timeline subscribes
/// to it, and only a subscribed room is sure to have the call memberships
/// that came with the ring (a room list entry carries the latest event
/// alone, and Continuwuity sends no state for what that left out).
pub(crate) fn observe(active: &Arc<Active>, room_id: &RoomId, raw: &Raw<AnySyncTimelineEvent>) {
    if active.rings.observe(&active.user_id, room_id, raw) {
        let active = active.clone();
        let room_id = room_id.to_string();
        spawn(async move {
            active.warm_quietly(&room_id, false).await;
            active.rings.changed.notify_one();
        });
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::owned_room_id;
    use serde_json::json;

    use super::*;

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
        );
        rings.observe(
            me,
            &room,
            &raw(ring("$c", "@friend:example.org", "ring", 1_000, 1_000)),
        );
        rings.observe(
            me,
            &room,
            &raw(ring("$c", "@friend:example.org", "ring", 1_000, 1_000)),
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
        );
        rings.observe(
            me,
            &other,
            &raw(ring("$b", "@friend:example.org", "ring", 1_000, 1_000)),
        );
        rings.observe(
            me,
            &room,
            &raw(ring("$c", "@friend:example.org", "ring", 5_000, 5_000)),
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
        rings.observe(me, &room, &raw(long));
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
        rings.observe(me, &room, &decline("@friend:example.org", "$x"));
        assert!(rings.declined.lock().unwrap().is_empty());
        rings.observe(me, &room, &decline("@me:example.org", "$y"));
        assert!(
            rings
                .declined
                .lock()
                .unwrap()
                .contains_key(<&EventId>::try_from("$y").unwrap())
        );
    }
}
