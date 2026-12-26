//! Rings: the calls someone else rings the account for, for the
//! `incomingCalls` stream, and declining them.
//!
//! Element Call rings with an RTC notification of type `ring` when it starts a
//! call in a direct chat. The ring refers to the caller's call membership,
//! which names the caller's device and when its membership began (its
//! `created_ts`, or else when the homeserver received it): the ring belongs
//! to that device's call of that generation. A refresh of the membership
//! keeps it ringing; the device starting the call again, or another device
//! of the caller's, does not. Only a ring in a direct chat
//! with its sender, the only other member, is taken in, and only while it
//! has not run out, was not declined, is newer than the room's last ring and
//! than the account's last answer there, is not a ring already taken in
//! (the same notification read again: through another sync, on reconnect,
//! or late), and its sender has not rung the room too often lately without an
//! answer; nothing is done for any other. A ring dated with or a little before the room's
//! last ring or answer is still a new attempt when it names a call
//! membership no ring there named: homeserver dates may tie or step back.
//! A ring is live while all of these hold: its lifetime has not run out; the room is still a
//! direct chat with its sender alone; the caller's device is in the room's
//! call with the generation the ring refers to (who is in a call is
//! `call_members`' one answer); the account
//! is not in that call from any device, and no device of it joined since the
//! ring; nobody of the account's declined it; its sender is not ignored; and
//! the room is not muted. A ring the account answered, declined or that ran
//! out never rings again. Answering and declining name the ring as the
//! stream gave it, and are refused once it no longer rings.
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
    calls::{DeclineParams, IncomingCall, RingRef},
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

use super::{Active, call_members, membership::MEMBERSHIP, room::MembersFor};
use crate::{
    conn::{Connection, Emitter},
    error::{Context, Result},
};

pub(crate) const RING_TYPES: [&str; 2] =
    ["org.matrix.msc4075.rtc.notification", "m.rtc.notification"];
const DECLINE_TYPES: [&str; 2] = ["org.matrix.msc4310.rtc.decline", "m.rtc.decline"];

/// How often live rings are checked again: a call joined, ended or declined
/// shows in the room's state, not as an event here.
const RECHECK: Duration = Duration::from_secs(1);

/// The longest a ring rings, whatever lifetime it names, in milliseconds.
/// Also how long a decline is kept: its ring may be read after it.
const MAX_RING_MS: u64 = 120_000;

/// How long a ring waits for its room to be known as a direct chat.
const DIRECT_PATIENCE: Duration = Duration::from_secs(10);

/// How long the member list of a ringing room is waited for.
const MEMBERS_PATIENCE: Duration = Duration::from_secs(30);

/// How long a ring waits for its room to show the call, in milliseconds.
/// After that, a room without a call means the call ended: the ring stops,
/// and a call started again there rings anew.
const CALL_GRACE_MS: u64 = 10_000;

/// How long the membership a ring names may take to read from the room's
/// history.
const CALLER_PATIENCE: Duration = Duration::from_secs(5);

/// How many rings one sender may start in one room within `RING_WINDOW_MS`
/// that the account does not answer.
const RING_LIMIT: usize = 3;
const RING_WINDOW_MS: u64 = 600_000;

/// How far before the room's last ring or answer, in milliseconds, a ring
/// naming a call membership not rung there yet is still taken for a new
/// attempt: homeserver dates of two events may tie, or step back when its
/// clock is set. Anything older is an old event.
const DATES_STEP_BACK_MS: u64 = 30_000;

/// How long after a call started answering a ring its retries may answer it
/// again, in milliseconds: the retries of a call that did not connect come
/// within seconds, and the user's own retry after them.
const ANSWER_RETRIES_MS: u64 = 600_000;
/// How many starts one answer may make: the page's own three attempts, and
/// a few times Reconnect after them.
const ANSWER_STARTS: u32 = 8;

/// Why an answer or a decline is refused.
pub(crate) const RING_ENDED: &str = "This call has ended";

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
    /// The device and generation that membership names, once read.
    caller: Caller,
    /// The name and picture the room shows the caller with, once looked up.
    shown: Shown,
}

/// How a room shows someone.
#[derive(Clone, Debug, Default, PartialEq)]
struct Shown {
    name: Option<String>,
    avatar_url: Option<String>,
}

/// What a ring's membership names.
#[derive(Clone, Debug, PartialEq)]
enum Caller {
    /// Not read yet.
    Unknown,
    /// The caller's device, and when its membership began.
    Device { device_id: String, generation: u64 },
    /// No call membership of the ring's sender.
    Nobody,
}

/// One device in a ring's room's call.
#[derive(Clone, Debug)]
struct InCall {
    user: OwnedUserId,
    device_id: String,
    /// When its membership began: `call_members`' `joined_ts`.
    generation: u64,
    event_id: Option<OwnedEventId>,
}

impl InCall {
    fn from_device(device: call_members::CallDevice) -> Option<Self> {
        Some(Self {
            user: OwnedUserId::try_from(device.user_id).ok()?,
            device_id: device.device_id,
            generation: device.joined_ts,
            event_id: device
                .event_id
                .and_then(|id| OwnedEventId::try_from(id).ok()),
        })
    }
}

#[derive(Default)]
pub(crate) struct Rings {
    candidates: Mutex<Vec<Candidate>>,
    /// The rings the account declined, with when the decline was seen.
    declined: Mutex<HashMap<OwnedEventId, u64>>,
    live: SharedObservable<Vec<IncomingCall>>,
    changed: Notify,
    /// When each sender rang in each room lately, since the account's last
    /// answer there.
    rung: Mutex<HashMap<(OwnedRoomId, OwnedUserId), VecDeque<u64>>>,
    /// The rings taken in, each with until when it is kept (past that, the
    /// ring read again has run out anyway), its room and the call membership
    /// it named.
    heard: Mutex<HashMap<OwnedEventId, Heard>>,
    /// The rooms being readied for a ring.
    warming: Mutex<HashSet<OwnedRoomId>>,
    /// The rings a call of this backend started answering, each with the
    /// answer that did: a retry of that answer, from the window that made it,
    /// answers the ring again for a while, while the caller is in the call
    /// it rang for.
    accepted: Mutex<HashMap<RingRef, Accepted>>,
    /// Per room, the place of its newest ring or of the account's last
    /// answer there, whichever is later, with when it was seen: a ring from
    /// before never rings, also once the ring that came after it is gone.
    floor: Mutex<HashMap<OwnedRoomId, (u64, u64)>>,
}

/// A ring taken in.
struct Heard {
    until: u64,
    room_id: OwnedRoomId,
    call: OwnedEventId,
}

/// The answer a call of this backend started for a ring.
struct Accepted {
    /// When the call that answered it started.
    at: u64,
    /// The answer, as the page names it.
    launch: String,
    /// The window it came from.
    conn: Weak<Connection>,
    /// The starts it made.
    starts: u32,
}

/// What the live check needs of a ring's room.
struct RoomFacts {
    joined: bool,
    /// Still a direct chat with the ring's sender alone.
    direct: bool,
    /// Who is in the room's call.
    in_call: Vec<InCall>,
    muted: bool,
    /// The name and picture the room shows the ring's sender with.
    shown: Shown,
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
    if room.in_call.iter().any(|device| device.user == own) {
        return Verdict::Gone;
    }
    // The caller's call: the device and generation the ring refers to.
    let rings_for = match &candidate.caller {
        Caller::Nobody => return Verdict::Gone,
        Caller::Unknown => false,
        Caller::Device {
            device_id,
            generation,
        } => room.in_call.iter().any(|device| {
            device.user == candidate.sender
                && device.device_id == *device_id
                && device.generation == *generation
        }),
    };
    if !rings_for {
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
        // A ring read again never rings again.
        if self.heard.lock().unwrap().contains_key(&candidate.event_id) {
            return None;
        }
        // A ring dated after the room's last ring or answer is a new one. One
        // dated with or before it is an older copy of an attempt the room
        // knows (decrypted late, read after the answer), also once that ring
        // is gone, unless it names a call membership no ring there named and
        // is dated only a little before.
        let floor = self
            .floor
            .lock()
            .unwrap()
            .get(&candidate.room_id)
            .map(|(floor, _)| *floor);
        let newer = floor.is_none_or(|floor| candidate.origin_ts > floor);
        if let Some(floor) = floor
            && !newer
            && (candidate.origin_ts.saturating_add(DATES_STEP_BACK_MS) < floor
                || self.heard.lock().unwrap().values().any(|heard| {
                    heard.room_id == candidate.room_id && heard.call == candidate.call
                }))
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
        // Kept until it cannot ring, whatever date its homeserver gave it.
        self.heard.lock().unwrap().insert(
            candidate.event_id.clone(),
            Heard {
                until: candidate.origin_ts.max(now).saturating_add(MAX_RING_MS),
                room_id: candidate.room_id.clone(),
                call: candidate.call.clone(),
            },
        );
        let sender = candidate.sender.clone();
        self.raise_floor(&candidate.room_id, candidate.origin_ts, now);
        // One ring per room, the latest: a call started again rings once. A
        // new attempt dated with or before the last ring goes beside it, and
        // which of them rings is the call's to say.
        if newer {
            candidates.retain(|c| c.room_id != candidate.room_id);
        }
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

    /// Raises the room's floor to `origin_ts`, no further than `now`: a ring
    /// dated ahead does not hold back the correctly dated ones after it.
    fn raise_floor(&self, room_id: &RoomId, origin_ts: u64, now: u64) {
        let origin_ts = origin_ts.min(now);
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
        // Whoever is answered may call again, as often as that goes on.
        self.rung
            .lock()
            .unwrap()
            .retain(|(room, _), _| room != room_id);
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
    /// the senders that have not rung lately, and the rings that cannot ring
    /// any more if read again.
    fn forget_old_declines(&self, now: u64) {
        self.declined
            .lock()
            .unwrap()
            .retain(|_, seen| now.saturating_sub(*seen) < MAX_RING_MS);
        self.rung.lock().unwrap().retain(|_, times| {
            times.retain(|t| now.saturating_sub(*t) < RING_WINDOW_MS);
            !times.is_empty()
        });
        self.heard
            .lock()
            .unwrap()
            .retain(|_, heard| now < heard.until);
        // A ring from before a floor this old has run out anyway.
        self.floor
            .lock()
            .unwrap()
            .retain(|_, (_, seen)| now.saturating_sub(*seen) < 2 * MAX_RING_MS);
    }

    /// The rings whose membership is not read yet: (room, sender, ring, membership).
    fn unresolved(&self) -> Vec<(OwnedRoomId, OwnedUserId, OwnedEventId, OwnedEventId)> {
        self.candidates
            .lock()
            .unwrap()
            .iter()
            .filter(|c| c.caller == Caller::Unknown)
            .map(|c| {
                (
                    c.room_id.clone(),
                    c.sender.clone(),
                    c.event_id.clone(),
                    c.call.clone(),
                )
            })
            .collect()
    }

    /// What a ring's membership names, read from the homeserver.
    fn resolve(&self, ring: &EventId, caller: Caller) {
        if caller == Caller::Unknown {
            return;
        }
        for candidate in self.candidates.lock().unwrap().iter_mut() {
            if candidate.event_id == ring && candidate.caller == Caller::Unknown {
                candidate.caller = caller.clone();
            }
        }
        self.changed.notify_one();
    }

    /// Whether `ring` is a ring that rings now, as the stream gave it.
    fn rings(&self, ring: &RingRef, now: u64) -> bool {
        self.live.get().iter().any(|live| {
            live.room_id == ring.room_id
                && live.sender == ring.caller
                && live.caller_device == ring.caller_device
                && live.generation == ring.generation
                && live.notification == ring.notification
                && live.expires_ts > now
        })
    }

    /// Whether a call may start answering `ring`: one that rings now, or
    /// one whose answer (`launch`, from the window `conn`) a call of this
    /// backend started lately and that made few starts yet. The caller being
    /// in the call is checked apart.
    fn may_answer(
        &self,
        ring: &RingRef,
        launch: Option<&str>,
        conn: &Arc<Connection>,
        now: u64,
    ) -> bool {
        let mut accepted = self.accepted.lock().unwrap();
        accepted.retain(|_, answer| now.saturating_sub(answer.at) < ANSWER_RETRIES_MS);
        if self.rings(ring, now) {
            return true;
        }
        accepted.get(ring).is_some_and(|answer| {
            Some(answer.launch.as_str()) == launch
                && answer.starts < ANSWER_STARTS
                && answer
                    .conn
                    .upgrade()
                    .is_some_and(|theirs| Arc::ptr_eq(&theirs, conn))
        })
    }

    /// Takes in that a call answering `ring` started, as the answer `launch`
    /// from the window `conn`: once it was admitted, never before. A start of
    /// another answer takes the place of the earlier one.
    pub(crate) fn accepted(
        &self,
        ring: &RingRef,
        launch: Option<&str>,
        conn: &Arc<Connection>,
        now: u64,
    ) {
        let Some(launch) = launch else {
            return;
        };
        let mut accepted = self.accepted.lock().unwrap();
        match accepted.get_mut(ring) {
            Some(answer) if answer.launch == launch => answer.starts += 1,
            _ => {
                accepted.insert(
                    ring.clone(),
                    Accepted {
                        at: now,
                        launch: launch.to_owned(),
                        conn: Arc::downgrade(conn),
                        starts: 1,
                    },
                );
            }
        }
    }

    /// Works out which rings are live from what their rooms are like, and
    /// forgets the ones that cannot ring again. A ring whose room was not
    /// looked at (it came during the look, or the room could not be read)
    /// waits for the next check, ringing on until its end if it rang; one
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
        let was_live = self.live.get();
        let mut candidates = self.candidates.lock().unwrap();
        let mut live = Vec::new();
        candidates.retain_mut(|c| {
            let Some(room) = facts.get(&(c.room_id.clone(), c.sender.clone())) else {
                if c.expires_ts > now
                    && was_live
                        .iter()
                        .any(|rang| rang.notification == c.event_id.as_str())
                {
                    live.push(c.clone());
                }
                return true;
            };
            if c.caller == Caller::Unknown
                && let Some(room) = room
                && let Some(caller) = caller_in(c, room)
            {
                c.caller = caller;
            }
            if let Some(room) = room {
                c.shown.clone_from(&room.shown);
            }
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
            .filter_map(|c| {
                let Caller::Device {
                    device_id,
                    generation,
                } = &c.caller
                else {
                    return None;
                };
                Some(IncomingCall {
                    room_id: c.room_id.to_string(),
                    sender: c.sender.to_string(),
                    sender_name: c.shown.name.clone(),
                    sender_avatar_url: c.shown.avatar_url.clone(),
                    caller_device: device_id.clone(),
                    generation: *generation,
                    notification: c.event_id.to_string(),
                    intent: c.intent,
                    expires_ts: c.expires_ts,
                })
            })
            .collect();
        drop(candidates);
        self.live.set_if_not_eq(live);
    }
}

/// The device and generation of the caller's that a ring's room shows under
/// the membership the ring names.
fn caller_in(candidate: &Candidate, room: &RoomFacts) -> Option<Caller> {
    room.in_call
        .iter()
        .find(|device| {
            device.user == candidate.sender && device.event_id.as_ref() == Some(&candidate.call)
        })
        .map(|device| Caller::Device {
            device_id: device.device_id.clone(),
            generation: device.generation,
        })
}

/// What the membership a ring names says, read from the room's history when
/// the room's state has moved on: the ring's sender's device and generation,
/// or nobody when it is no call membership of the sender's. Unknown while it
/// cannot be read.
async fn read_caller(room: &matrix_sdk::Room, sender: &UserId, call: &EventId) -> Caller {
    let Ok(event) = room.load_or_fetch_event(call, None).await else {
        return Caller::Unknown;
    };
    let Ok(event) = event.raw().deserialize_as_unchecked::<serde_json::Value>() else {
        return Caller::Nobody;
    };
    if event.get("event_id").and_then(serde_json::Value::as_str) != Some(call.as_str()) {
        return Caller::Nobody;
    }
    call_members::call_devices(&[event], |user| user == sender.as_str())
        .into_iter()
        .next()
        .map_or(Caller::Nobody, |device| Caller::Device {
            device_id: device.device_id,
            generation: device.joined_ts,
        })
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

/// What a ring's room is like, for the live check: None when the room is
/// not there, `Err` when its store cannot be read, which says nothing about
/// the call: the ring is not decided on now.
async fn room_facts(
    active: &Active,
    room_id: &RoomId,
    sender: &UserId,
) -> std::result::Result<Option<RoomFacts>, ()> {
    let Some(room) = active.client.get_room(room_id) else {
        return Ok(None);
    };
    let in_call = call_members::devices_in(&room, &active.members_told)
        .await
        .map_err(|_| ())?
        .into_iter()
        .filter_map(InCall::from_device)
        .collect();
    Ok(Some(RoomFacts {
        joined: room.state() == RoomState::Joined,
        direct: one_to_one(&room, sender),
        in_call,
        muted: active
            .rules()
            .room(room_id.as_str())
            .is_some_and(|rule| rule.muted),
        // From what is stored: a ring asks the homeserver for nobody.
        shown: Shown {
            name: active.name_apart(&room, sender).await,
            avatar_url: active
                .shown_as(&room, sender)
                .await
                .and_then(|(_, picture)| picture),
        },
    }))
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
        caller: Caller::Unknown,
        shown: Shown::default(),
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
                if let Ok(found) = room_facts(&active, &room_id, &sender).await {
                    facts.insert((room_id, sender), found);
                }
            }
            // A ring whose membership the room's state no longer shows: what
            // it names is read from the room's history.
            for (room_id, sender, ring, call) in rings.unresolved() {
                let shown = facts
                    .get(&(room_id.clone(), sender.clone()))
                    .and_then(Option::as_ref)
                    .is_some_and(|room| {
                        room.in_call
                            .iter()
                            .any(|device| device.event_id.as_ref() == Some(&call))
                    });
                if shown {
                    continue;
                }
                // One slow room does not hold up the others' rings.
                if let Some(room) = active.client.get_room(&room_id)
                    && let Ok(caller) = matrix_sdk::timeout::timeout(
                        read_caller(&room, &sender, &call),
                        CALLER_PATIENCE,
                    )
                    .await
                {
                    rings.resolve(&ring, caller);
                }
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
    /// every device of the account's. Refused once the ring no longer rings.
    pub(super) async fn call_decline(&self, params: DeclineParams) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let event_id = <&EventId>::try_from(params.notification.as_str())
            .map_err(|e| BackendError::bad_request(format!("event ID: {e}")))?;
        if !self.rings.rings(&params, now()) || !self.caller_in_call(&room, &params).await {
            return Err(BackendError::bad_request(RING_ENDED));
        }
        let content = room
            .make_decline_call_event(event_id)
            .await
            .map_err(|e| BackendError::bad_request(e.to_string()))?;
        // The ring stops once the homeserver has the decline: until then
        // the caller and the account's other devices go on ringing, so this
        // one does too.
        if let Err(error) = room.send(content).await {
            if !super::send_queue::waits_for_identity(&error) {
                return Err(error).context("sending the decline");
            }
            // Nothing encrypted goes to the caller, not even this: the ring
            // stops here, and at the caller's by itself.
            tracing::info!("declined here alone: the caller has another identity");
        }
        self.rings.decline(event_id.to_owned());
        self.rings
            .accepted
            .lock()
            .unwrap()
            .retain(|answered, _| answered.notification != params.notification);
        Ok(())
    }

    /// Whether a call may start answering `ring`: it rings now, or a call of
    /// this backend started answering it lately (a retry), and the caller's
    /// device is in the room's call with the generation the ring named.
    pub(super) async fn may_answer(
        &self,
        room: &matrix_sdk::Room,
        ring: &RingRef,
        launch: Option<&str>,
        conn: &Arc<Connection>,
    ) -> bool {
        ring.room_id == room.room_id().as_str()
            && self.rings.may_answer(ring, launch, conn, now())
            && self.caller_in_call(room, ring).await
    }

    /// Whether the caller's device is in the room's call now, with the
    /// generation `ring` names.
    async fn caller_in_call(&self, room: &matrix_sdk::Room, ring: &RingRef) -> bool {
        call_members::devices_in(room, &self.members_told)
            .await
            .is_ok_and(|devices| {
                devices.iter().any(|device| {
                    device.user_id == ring.caller
                        && device.device_id == ring.caller_device
                        && device.joined_ts == ring.generation
                })
            })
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
///
/// A chat just joined may ring before the sync has brought the account data
/// that makes it a direct chat: its ring waits for that, a while.
pub(crate) fn observe(active: &Arc<Active>, room_id: &RoomId, raw: &Raw<AnySyncTimelineEvent>) {
    let Some(room) = active.client.get_room(room_id) else {
        return;
    };
    if !may_become_direct(&room)
        || candidate(room_id, raw, now()).is_none_or(|ring| ring.sender == active.user_id)
    {
        take_in(active, &room, raw);
        return;
    }
    let waiting = active.clone();
    let raw = raw.clone();
    active.keep(spawn(async move {
        let mut info = room.subscribe_info();
        let direct = async { while may_become_direct(&room) && info.next().await.is_some() {} };
        if matrix_sdk::timeout::timeout(direct, DIRECT_PATIENCE)
            .await
            .is_ok()
        {
            take_in(&waiting, &room, &raw);
        }
    }));
}

/// Whether the room has no more members than a direct chat and is not known
/// as one.
fn may_become_direct(room: &matrix_sdk::Room) -> bool {
    room.direct_targets_length() == 0 && room.joined_members_count() <= 2
}

/// [`observe`], for a room known as a direct chat or not one.
fn take_in(active: &Arc<Active>, room: &matrix_sdk::Room, raw: &Raw<AnySyncTimelineEvent>) {
    let room_id = room.room_id();
    let muted = active
        .rules()
        .room(room_id.as_str())
        .is_some_and(|rule| rule.muted);
    let eligible =
        |sender: &UserId| !muted && room.state() == RoomState::Joined && one_to_one(room, sender);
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
            // A call counts only its members known to be in the room, and a
            // homeserver that loads members lazily names the caller of a
            // chat never opened here nowhere else.
            let caller = async {
                if let Some(room) = active.client.get_room(&room_id) {
                    active.load_member(&room, &sender, MembersFor::ItsOwn).await;
                }
            };
            let members = matrix_sdk::timeout::timeout(caller, MEMBERS_PATIENCE);
            let ((), _) =
                futures_util::join!(active.warm_quietly(room_id.as_str(), false), members);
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

    /// A device in the room's call: `user`'s `device`, its membership
    /// begun at `generation`, as the event `event`.
    fn in_call(user: &OwnedUserId, device: &str, generation: u64, event: &str) -> InCall {
        InCall {
            user: user.clone(),
            device_id: device.to_owned(),
            generation,
            event_id: Some(OwnedEventId::try_from(event).unwrap()),
        }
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

    /// Two people who call each other again and again: whoever is answered is
    /// not held back, however often they call. Unanswered, they are.
    #[test]
    fn a_sender_who_is_answered_rings_again_as_often_as_they_call() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let me = "@me:example.org";
        let mut at = MilliSecondsSinceUnixEpoch::now().get().into();
        let mut calls = 0;
        let mut call = |at: u64| {
            calls += 1;
            let ring = attempt(&format!("$r{calls}"), &format!("$call{calls}"), at);
            observe(&rings, &room, ring, at)
        };
        for n in 0..10 {
            assert!(call(at), "call {n}");
            // Answered on a device of the account's.
            let joined = json!({
                "type": MEMBERSHIP,
                "event_id": format!("$joined{n}"),
                "sender": me,
                "state_key": format!("_{me}_PHONE_m.call"),
                "origin_server_ts": at + 1_000,
                "content": {
                    "application": "m.call", "call_id": "", "scope": "m.room",
                    "device_id": "PHONE", "expires": 14_400_000,
                    "focus_active": { "type": "livekit", "focus_selection": "multi_sfu" },
                    "foci_preferred": [],
                },
            });
            assert!(!observe(&rings, &room, joined, at + 1_000));
            at += 5_000;
        }
        for n in 0..RING_LIMIT {
            assert!(call(at), "unanswered {n}");
            at += 5_000;
        }
        assert!(!call(at));
    }

    /// A ring of the call membership `call`, dated `origin` by its
    /// homeserver.
    fn attempt(event_id: &str, call: &str, origin: u64) -> serde_json::Value {
        let mut event = ring(event_id, "@friend:example.org", "ring", origin, origin);
        event["content"]["m.relates_to"]["event_id"] = json!(call);
        // Rings as long as any ring does.
        event["content"]["lifetime"] = json!(MAX_RING_MS);
        event
    }

    #[test]
    fn a_new_attempt_dated_with_or_just_before_the_last_ring_rings() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let at = 100_000;
        assert!(observe(&rings, &room, attempt("$a", "$first", at), at));
        rings.decline(OwnedEventId::try_from("$a").unwrap());
        // The caller calls again: the same date to the millisecond.
        assert!(observe(
            &rings,
            &room,
            attempt("$b", "$second", at),
            at + 10
        ));
        // And again, once the homeserver's clock stepped back five seconds.
        assert!(observe(
            &rings,
            &room,
            attempt("$c", "$third", at - 5_000),
            at + 20
        ));
        let ids: Vec<String> = rings
            .candidates
            .lock()
            .unwrap()
            .iter()
            .map(|c| c.event_id.to_string())
            .collect();
        assert!(ids.contains(&"$b".to_owned()) && ids.contains(&"$c".to_owned()));
    }

    #[test]
    fn a_new_attempt_dated_with_the_accounts_answer_rings() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let at = 100_000;
        assert!(observe(
            &rings,
            &room,
            attempt("$a", "$first", at - 1_000),
            at
        ));
        rings.answered(&room, at, at);
        assert!(rings.candidates.lock().unwrap().is_empty());
        // The answered call's ring read late does not ring; a new attempt
        // dated with the answer does.
        assert!(!observe(
            &rings,
            &room,
            attempt("$late", "$first", at),
            at + 10
        ));
        assert!(observe(
            &rings,
            &room,
            attempt("$b", "$second", at),
            at + 20
        ));
    }

    #[test]
    fn a_ring_dated_ahead_does_not_silence_the_attempts_after_it() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let at = 100_000;
        // A homeserver ten minutes ahead, then right again.
        assert!(observe(
            &rings,
            &room,
            attempt("$a", "$first", at + 600_000),
            at
        ));
        assert!(observe(
            &rings,
            &room,
            attempt("$b", "$second", at + 1_000),
            at + 1_000
        ));
    }

    #[test]
    fn an_old_ring_of_a_call_not_rung_yet_does_not_ring() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let at = 100_000;
        assert!(observe(&rings, &room, attempt("$new", "$second", at), at));
        // A minute older than the last ring: an old event, whatever it names.
        assert!(!observe(
            &rings,
            &room,
            attempt("$old", "$first", at - 60_000),
            at + 10
        ));
    }

    #[test]
    fn a_ring_read_again_does_not_ring_again() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let friend = "@friend:example.org";
        assert!(observe(
            &rings,
            &room,
            ring("$a", friend, "ring", 1_000, 1_000),
            NOW
        ));
        // Read again through another sync while it rings, and after it
        // stopped ringing and was dropped.
        assert!(!observe(
            &rings,
            &room,
            ring("$a", friend, "ring", 1_000, 1_000),
            NOW + 10
        ));
        rings.candidates.lock().unwrap().clear();
        assert!(!observe(
            &rings,
            &room,
            ring("$a", friend, "ring", 1_000, 1_000),
            NOW + 20
        ));
    }

    #[test]
    fn a_ring_dated_ahead_read_again_much_later_does_not_ring_again() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let friend = "@friend:example.org";
        // Its homeserver's clock runs ten minutes ahead.
        let ahead = NOW + 600_000;
        assert!(observe(
            &rings,
            &room,
            ring("$a", friend, "ring", ahead, ahead),
            NOW
        ));
        // It stopped ringing; long after, what the room remembers of it is
        // forgotten, and it is read again.
        rings.candidates.lock().unwrap().clear();
        let later = NOW + 5 * MAX_RING_MS;
        rings.forget_old_declines(later);
        assert!(!observe(
            &rings,
            &room,
            ring("$a", friend, "ring", ahead, ahead),
            later
        ));
        // Once its date is past by more than a ring's longest, it is
        // forgotten too: read again then, it has run out.
        let past = ahead + MAX_RING_MS;
        rings.forget_old_declines(past);
        assert!(rings.heard.lock().unwrap().is_empty());
        assert!(!observe(
            &rings,
            &room,
            ring("$a", friend, "ring", ahead, ahead),
            past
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
            caller: Caller::Device {
                device_id: "PHONE".to_owned(),
                generation: 900,
            },
            shown: Shown::default(),
        };
        let facts = |in_call: Vec<InCall>, muted: bool| RoomFacts {
            joined: true,
            direct: true,
            in_call,
            muted,
            shown: Shown::default(),
        };
        let check = |facts: RoomFacts, ignored: bool, now: u64| {
            verdict(&candidate, Some(&facts), me, false, ignored, now, now)
        };
        let caller = || vec![in_call(&friend, "PHONE", 900, "$call")];
        assert_eq!(check(facts(caller(), false), false, 2_000), Verdict::Live);
        assert_eq!(check(facts(caller(), true), false, 2_000), Verdict::Quiet);
        assert_eq!(check(facts(caller(), false), true, 2_000), Verdict::Gone);
        // Someone else's call in the room, not the caller's.
        let other = || vec![in_call(&someone, "PHONE", 900, "$other")];
        assert_eq!(check(facts(other(), false), false, 2_000), Verdict::Quiet);
        assert_eq!(check(facts(other(), false), false, 20_000), Verdict::Gone);
        // Answered here or on another device: gone for good.
        let mut answered = caller();
        answered.push(in_call(&me.to_owned(), "LAPTOP", 1_500, "$answer"));
        assert_eq!(check(facts(answered, false), false, 2_000), Verdict::Gone);
        assert_eq!(
            check(facts(Vec::new(), false), false, 70_000),
            Verdict::Gone
        );
    }

    #[test]
    fn a_ring_belongs_to_its_callers_device_and_the_generation_of_its_call() {
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        let friend = matrix_sdk::ruma::owned_user_id!("@friend:example.org");
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        assert!(observe(
            &rings,
            &room,
            ring("$a", friend.as_str(), "ring", 1_000, 1_000),
            NOW
        ));
        let look = |in_call: Vec<InCall>, now: u64| {
            let facts = HashMap::from([(
                (room.clone(), friend.clone()),
                Some(RoomFacts {
                    joined: true,
                    direct: true,
                    in_call,
                    muted: false,
                    shown: Shown {
                        name: Some("Friend".to_owned()),
                        avatar_url: Some("mxc://example.org/friend".to_owned()),
                    },
                }),
            )]);
            rings.recheck(me, &facts, &HashSet::new(), now);
            rings.live.get()
        };
        // The membership it names gives the caller's device and generation.
        let live = look(vec![in_call(&friend, "PHONE", 900, "$call")], NOW);
        assert_eq!(live.len(), 1);
        assert_eq!(
            (live[0].caller_device.as_str(), live[0].generation),
            ("PHONE", 900)
        );
        assert_eq!(live[0].notification, "$a");
        assert_eq!(live[0].sender_name.as_deref(), Some("Friend"));
        assert_eq!(
            live[0].sender_avatar_url.as_deref(),
            Some("mxc://example.org/friend")
        );
        // A refresh of that membership, a new event of the same generation,
        // keeps it ringing.
        assert_eq!(
            look(vec![in_call(&friend, "PHONE", 900, "$refreshed")], NOW).len(),
            1
        );
        // Another device of the caller's in the call does not.
        assert!(look(vec![in_call(&friend, "TABLET", 900, "$tablet")], NOW).is_empty());
        // Nor does the device starting the call again: once the grace is
        // over, the ring is gone for good.
        let again = || vec![in_call(&friend, "PHONE", 5_000, "$again")];
        assert!(look(again(), NOW).is_empty());
        assert_eq!(rings.candidates.lock().unwrap().len(), 1);
        assert!(look(again(), NOW + CALL_GRACE_MS + 1).is_empty());
        assert!(rings.candidates.lock().unwrap().is_empty());
    }

    #[test]
    fn a_ring_names_a_call_and_rings_only_in_a_direct_chat() {
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        let friend = matrix_sdk::ruma::owned_user_id!("@friend:example.org");
        let rings = Rings::default();
        let room = owned_room_id!("!other:example.org");
        // A ring that names no call, or names it wrongly, rings for none.
        let mut unnamed = ring("$b", friend.as_str(), "ring", 1_000, 1_000);
        unnamed["content"]
            .as_object_mut()
            .unwrap()
            .remove("m.relates_to");
        let mut broken = ring("$c", friend.as_str(), "ring", 1_000, 1_000);
        broken["content"]["m.relates_to"] = json!({ "rel_type": "m.reference" });
        assert!(!observe(&rings, &room, unnamed, NOW));
        assert!(!observe(&rings, &room, broken, NOW));
        // The room is no direct chat any more (someone else joined it).
        assert!(observe(
            &rings,
            &room,
            ring("$a", friend.as_str(), "ring", 1_000, 1_000),
            NOW
        ));
        let candidate = rings.candidates.lock().unwrap()[0].clone();
        let facts = RoomFacts {
            joined: true,
            direct: false,
            in_call: vec![in_call(&friend, "PHONE", 900, "$call")],
            muted: false,
            shown: Shown::default(),
        };
        assert_eq!(
            verdict(&candidate, Some(&facts), me, false, false, NOW, NOW),
            Verdict::Gone
        );
    }

    #[test]
    fn a_ring_whose_membership_names_no_call_of_its_sender_is_gone() {
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        let friend = matrix_sdk::ruma::owned_user_id!("@friend:example.org");
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        assert!(observe(
            &rings,
            &room,
            ring("$a", friend.as_str(), "ring", 1_000, 1_000),
            NOW
        ));
        // The room's state has moved on: what the ring names is read apart.
        let unresolved = rings.unresolved();
        assert_eq!(unresolved.len(), 1);
        assert_eq!(unresolved[0].3.as_str(), "$call");
        rings.resolve(&unresolved[0].2, Caller::Unknown);
        assert!(!rings.unresolved().is_empty(), "not read yet stays unread");
        rings.resolve(&unresolved[0].2, Caller::Nobody);
        let facts = HashMap::from([(
            (room.clone(), friend.clone()),
            Some(RoomFacts {
                joined: true,
                direct: true,
                in_call: vec![in_call(&friend, "PHONE", 900, "$later")],
                muted: false,
                shown: Shown::default(),
            }),
        )]);
        rings.recheck(me, &facts, &HashSet::new(), NOW);
        assert!(rings.candidates.lock().unwrap().is_empty());
    }

    #[test]
    fn a_ring_is_answered_or_declined_only_as_it_rings_and_an_answer_retried_while_its_call_lasts()
    {
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        let friend = matrix_sdk::ruma::owned_user_id!("@friend:example.org");
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        assert!(observe(
            &rings,
            &room,
            ring("$a", friend.as_str(), "ring", NOW, NOW),
            NOW
        ));
        let facts = HashMap::from([(
            (room.clone(), friend.clone()),
            Some(RoomFacts {
                joined: true,
                direct: true,
                in_call: vec![in_call(&friend, "PHONE", 900, "$call")],
                muted: false,
                shown: Shown::default(),
            }),
        )]);
        rings.recheck(me, &facts, &HashSet::new(), NOW);
        let ring = RingRef {
            room_id: room.to_string(),
            caller: friend.to_string(),
            caller_device: "PHONE".to_owned(),
            generation: 900,
            notification: "$a".to_owned(),
        };
        assert!(rings.rings(&ring, NOW));
        // Each part of the reference counts.
        let stale = [
            RingRef {
                generation: 800,
                ..ring.clone()
            },
            RingRef {
                caller_device: "TABLET".to_owned(),
                ..ring.clone()
            },
            RingRef {
                notification: "$earlier".to_owned(),
                ..ring.clone()
            },
            RingRef {
                caller: "@someone:example.org".to_owned(),
                ..ring.clone()
            },
        ];
        let window = Connection::new(Arc::new(|_| {}));
        let other_window = Connection::new(Arc::new(|_| {}));
        for stale in &stale {
            assert!(!rings.rings(stale, NOW), "{stale:?}");
            assert!(
                !rings.may_answer(stale, Some("press"), &window, NOW),
                "{stale:?}"
            );
        }
        // Past its end, it is not rung, whatever the last look said.
        let end = NOW + 30_000;
        assert!(!rings.rings(&ring, end));
        // A press whose call was refused before it started gives its
        // retries nothing.
        assert!(rings.may_answer(&ring, Some("refused"), &window, NOW + 1));
        // Answered: the call started, and the ring is gone.
        assert!(rings.may_answer(&ring, Some("press"), &window, NOW + 1));
        rings.accepted(&ring, Some("press"), &window, NOW + 1);
        rings.recheck(
            me,
            &HashMap::from([((room.clone(), friend.clone()), None)]),
            &HashSet::new(),
            NOW + 2,
        );
        assert!(!rings.rings(&ring, NOW + 2));
        // A retry of that answer, from its window, may answer it again for a
        // while; a refused press, another press, another window, or no
        // answer named may not.
        assert!(rings.may_answer(&ring, Some("press"), &window, NOW + 3_000));
        assert!(!rings.may_answer(&ring, Some("refused"), &window, NOW + 3_000));
        assert!(!rings.may_answer(&ring, Some("stale card"), &window, NOW + 3_000));
        assert!(!rings.may_answer(&ring, Some("press"), &other_window, NOW + 3_000));
        assert!(!rings.may_answer(&ring, None, &window, NOW + 3_000));
        assert!(!rings.may_answer(&ring, Some("press"), &window, NOW + 1 + ANSWER_RETRIES_MS));
    }

    #[test]
    fn an_answer_starts_a_few_times_at_most() {
        let rings = Rings::default();
        let ring = RingRef {
            room_id: "!den:example.org".to_owned(),
            caller: "@friend:example.org".to_owned(),
            caller_device: "PHONE".to_owned(),
            generation: 900,
            notification: "$a".to_owned(),
        };
        let window = Connection::new(Arc::new(|_| {}));
        let at = now();
        for _ in 0..ANSWER_STARTS {
            assert!(!rings.rings(&ring, at));
            rings.accepted(&ring, Some("press"), &window, at);
        }
        assert!(!rings.may_answer(&ring, Some("press"), &window, at));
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
                shown: Shown::default(),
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
                in_call: vec![in_call(&friend, "PHONE", 900, "$call")],
                muted: false,
                shown: Shown::default(),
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

    #[test]
    fn a_ring_whose_room_cannot_be_read_rings_on_until_it_can() {
        let rings = Rings::default();
        let room = owned_room_id!("!den:example.org");
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        let friend = matrix_sdk::ruma::owned_user_id!("@friend:example.org");
        assert!(observe(
            &rings,
            &room,
            ring("$a", friend.as_str(), "ring", NOW, NOW),
            NOW
        ));
        let readable = HashMap::from([(
            (room.clone(), friend.clone()),
            Some(RoomFacts {
                joined: true,
                direct: true,
                in_call: vec![in_call(&friend, "PHONE", 900, "$call")],
                muted: false,
                shown: Shown::default(),
            }),
        )]);
        rings.recheck(me, &readable, &HashSet::new(), NOW);
        assert_eq!(rings.live.get().len(), 1);
        // The store cannot be read: the room is not looked at, and the ring
        // rings on, as it did.
        rings.recheck(me, &HashMap::new(), &HashSet::new(), NOW + 1_000);
        assert_eq!(rings.live.get().len(), 1);
        assert_eq!(rings.candidates.lock().unwrap().len(), 1);
        // The next look that can read it decides.
        rings.recheck(me, &readable, &HashSet::new(), NOW + 2_000);
        assert_eq!(rings.live.get().len(), 1);
        // Past its end it is gone, read or not.
        rings.recheck(me, &HashMap::new(), &HashSet::new(), NOW + 200_000);
        assert!(rings.live.get().is_empty());
    }
}
