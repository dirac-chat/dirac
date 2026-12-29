//! What passes between a call's widget and the SDK's widget driver, beyond
//! what the driver itself decides: the room's call memberships as the call
//! has them, and the call's keys that wait for a device. Nothing here reads
//! or waits for anything: each step is given the room as one read of its
//! store found it ([`Roster`]), or nothing when that read failed, and says
//! what goes to the widget and to the driver ([`Out`]).
//!
//! Two rules decide it all.
//!
//! - **The roster.** The widget is given the room's call memberships as the
//!   roster has them (`call_members::projected`): the event that holds each
//!   key now, with empty content when it is not a device in the call. What
//!   it last got in a state update is kept ([`Bridge::given`]); every step
//!   that has a roster publishes what differs from it, each membership that
//!   counts after its sender's member event when the widget was not given
//!   that one (Element Call counts a membership only of a member it knows
//!   joined), and only what is published counts as given. A step without a
//!   roster publishes nothing and changes nothing, so the next step publishes
//!   it. A timeline event or a read of history is never state to the widget,
//!   and never counts as given.
//! - **The keys.** A key that waits has one recipient and one owner, this
//!   bridge: a key a send of the widget left out or could not deliver goes to
//!   its device through the driver's checked send. The widget takes it for
//!   sent and uses it, so it is tried for as long as the device is in the
//!   call and the widget made no newer one for it. A key that came from a
//!   device not in the call yet waits for that device and goes to the widget.
//!   Only a key whose device is not in the call is given up, after
//!   [`KEY_WAIT_MS`]. Request IDs made here are random: an answer is matched
//!   to what it answers by its ID, and nothing else is read from it.

use std::{
    collections::{BTreeSet, HashMap, HashSet, VecDeque},
    time::Duration,
};

use serde_json::{Value, json};

use super::{
    call_members::{self, CallDevice, CallState},
    call_scope::{self, Incoming},
    membership::MEMBERSHIP,
};

/// The member event type.
const MEMBER: &str = "m.room.member";
/// The field of a to-device send that carries to the driver how long an
/// attempt may take: a later one decides anew who is in the call.
pub(crate) const NOT_AFTER: &str = "chat.dirac.not_after";
/// How long a key waits for a device to come into the call, not counting the
/// time in which someone may be in it who is not listed.
const KEY_WAIT_MS: u64 = 60_000;
/// The most keys that wait for the widget: the oldest is given up first.
const KEYS_WAITING: usize = 64;
/// The waits between two attempts to send a key whose send failed. The second
/// ends once a member list that was refused may be asked for again
/// (`MEMBERS_KEY_FAILED`): an attempt before that fails without asking.
const RETRY_AFTER_MS: [u64; 3] = [2_000, 8_000, 15_000];
/// How often the bridge looks again while something waits, or a roster
/// could not be read.
const TICK_MS: u64 = 2_000;

/// The room's call as one read of its store found it.
pub(crate) struct Roster {
    events: Vec<Value>,
    members: HashMap<String, Value>,
    devices: Vec<CallDevice>,
    current: HashMap<String, String>,
    lacking: BTreeSet<String>,
}

impl Roster {
    /// `listed`: whether the room's member list is all here.
    pub(crate) fn new(state: CallState, listed: bool) -> Self {
        let devices = state.devices();
        let current = state.current();
        let lacking = if listed {
            BTreeSet::new()
        } else {
            state.lacking()
        };
        Self {
            events: state.events,
            members: state.members,
            devices,
            current,
            lacking,
        }
    }

    /// The devices in the call.
    pub(crate) fn devices(&self) -> &[CallDevice] {
        &self.devices
    }

    fn has(&self, (user, device): &(String, String)) -> bool {
        self.devices
            .iter()
            .any(|known| known.user_id == *user && known.device_id == *device)
    }

    /// `event` as the widget is given it, or none when it is not the event
    /// that holds its key now.
    fn projected(&self, event: Value) -> Option<Value> {
        call_members::projected(event, &self.current, &self.devices)
    }
}

/// Where a message goes.
#[derive(Debug, PartialEq)]
pub(crate) enum Out {
    Widget(String),
    Driver(String),
}

/// A key for a device a send of the widget left out or could not reach.
struct Outgoing {
    recipient: (String, String),
    kind: String,
    content: Value,
    /// Given up after then: until its device was in the call once.
    until: Option<u64>,
    /// Not tried before then.
    not_before: u64,
    attempts: usize,
    /// When it was last sent.
    sent_at: u64,
    /// The ID of the send of it under way.
    sending: Option<String>,
}

/// A key from a device not in the call yet.
struct Early {
    deadline: u64,
    message: Value,
}

/// The bridge of one call.
pub(crate) struct Bridge {
    widget_id: String,
    room_id: String,
    /// The driver gave the widget its first state update. Before that, the
    /// widget may not have loaded, and what it is told is lost.
    begun: bool,
    /// The call memberships the widget last got in a state update, by key,
    /// as it got them.
    given: HashMap<String, Value>,
    /// The users the widget last got a member event of in a state update
    /// that says they joined.
    joined: HashSet<String>,
    outgoing: VecDeque<Outgoing>,
    /// The sends made here that are not answered yet.
    asked: HashSet<String>,
    early: VecDeque<Early>,
    /// A step had no roster: the next tick publishes what it could not.
    behind: bool,
    /// Those in the call, or who may be, whom the stored members do not have.
    lacking: BTreeSet<String>,
    /// When the room's member list last came.
    listed_at: Option<u64>,
    /// When the bridge looks again.
    look_at: Option<u64>,
    /// How often the widget had asked to leave the call when last seen.
    leaves: u64,
}

/// The actions of the driver's notifications to the widget: nothing waits
/// for the widget's answer to one.
const NOTIFICATIONS: [&str; 3] = ["update_state", "send_event", "send_to_device"];

/// Whether a message of the widget is its answer to a notification of the
/// driver's or of this bridge: no one reads it.
pub(crate) fn answers_notification(message: &Value) -> bool {
    message.get("api").and_then(Value::as_str) == Some("toWidget")
        && message.get("response").is_some()
        && message
            .get("action")
            .and_then(Value::as_str)
            .is_some_and(|action| NOTIFICATIONS.contains(&action))
}

/// Whether the bridge needs a roster to take a message of the driver in.
pub(crate) fn needs_roster(message: &Value) -> bool {
    let api = message.get("api").and_then(Value::as_str);
    let action = message
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if api == Some("fromWidget") {
        return message.get("response").is_some()
            && matches!(action, "send_to_device" | "org.matrix.msc2876.read_events");
    }
    if api != Some("toWidget") {
        return false;
    }
    match action {
        // Only the call's own kinds change who is in the call.
        "send_event" => matches!(text(message, "/data/type"), Some(MEMBERSHIP | MEMBER)),
        _ => NOTIFICATIONS.contains(&action),
    }
}

/// Whether a message of the driver answers a request to send a key.
pub(crate) fn answers_key_send(message: &Value) -> bool {
    message.get("api").and_then(Value::as_str) == Some("fromWidget")
        && message.get("action").and_then(Value::as_str) == Some("send_to_device")
        && message.get("response").is_some()
}

fn text<'a>(value: &'a Value, pointer: &str) -> Option<&'a str> {
    value.pointer(pointer).and_then(Value::as_str)
}

impl Bridge {
    pub(crate) fn new(widget_id: &str, room_id: &str) -> Self {
        Self {
            widget_id: widget_id.to_owned(),
            room_id: room_id.to_owned(),
            begun: false,
            given: HashMap::new(),
            joined: HashSet::new(),
            outgoing: VecDeque::new(),
            asked: HashSet::new(),
            early: VecDeque::new(),
            behind: false,
            lacking: BTreeSet::new(),
            listed_at: None,
            look_at: None,
            leaves: 0,
        }
    }

    /// Whether the bridge wants to look again: something waits.
    fn wants_tick(&self) -> bool {
        self.behind
            || !self.lacking.is_empty()
            || !self.outgoing.is_empty()
            || !self.early.is_empty()
    }

    /// How long until the bridge wants to look again, if anything waits. The
    /// time runs on whatever else happens, until a [`step`](Self::step).
    pub(crate) fn next_look(&mut self, now: u64) -> Option<Duration> {
        if !self.wants_tick() {
            self.look_at = None;
            return None;
        }
        // The clock may be set back.
        let at = self.look_at.unwrap_or(u64::MAX).min(now + TICK_MS);
        self.look_at = Some(at);
        Some(Duration::from_millis(at.saturating_sub(now)))
    }

    /// The users in the call, or who may be, whom the stored members do not
    /// have: only the homeserver tells.
    pub(crate) fn lacking(&self) -> &BTreeSet<String> {
        &self.lacking
    }

    /// The room's member list came: a step, in which the keys whose send
    /// failed are due.
    pub(crate) fn list_came(&mut self, roster: Option<&Roster>, now: u64) -> Vec<Out> {
        self.listed_at = Some(now);
        for key in &mut self.outgoing {
            key.not_before = now;
        }
        self.step(roster, now)
    }

    /// Takes in how often the widget asked to leave the call so far
    /// (`Scope::leaves`), before a message of the driver is taken in and after
    /// it: after another leave no key that waits goes out any more, nor one
    /// that is due in `out`.
    pub(crate) fn leaves_seen(&mut self, leaves: u64, out: &mut Vec<Out>) {
        if leaves == self.leaves {
            return;
        }
        self.leaves = leaves;
        self.outgoing.clear();
        out.retain(|out| matches!(out, Out::Widget(_)));
    }

    /// Takes in the driver's answer to a request to send a key. One of the
    /// widget's is only told to it where the key is not `of_use` any more, as
    /// the call was left since.
    pub(crate) fn key_answered(
        &mut self,
        answer: Value,
        of_use: bool,
        roster: Option<&Roster>,
        now: u64,
    ) -> Vec<Out> {
        let made_here = text(&answer, "/requestId").is_some_and(|id| self.asked.contains(id));
        if !of_use && !made_here {
            return vec![Out::Widget(answer.to_string())];
        }
        self.driver_said(answer, roster, now)
    }

    /// Takes in a message of the driver, with the roster as read for it
    /// ([`needs_roster`]), and says what goes where.
    pub(crate) fn driver_said(
        &mut self,
        mut message: Value,
        roster: Option<&Roster>,
        now: u64,
    ) -> Vec<Out> {
        let api = message
            .get("api")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let action = message
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        if api == "fromWidget" && message.get("response").is_some() {
            return self.answered(message, roster, now);
        }
        if api != "toWidget" {
            return vec![Out::Widget(message.to_string())];
        }
        match action.as_str() {
            "update_state" => {
                let Some(Value::Array(state)) = message.pointer_mut("/data/state") else {
                    return vec![Out::Widget(message.to_string())];
                };
                // The call memberships the widget is given are the roster's,
                // whatever the driver's update holds.
                let mut kept: Vec<Value> = std::mem::take(state)
                    .into_iter()
                    .filter(|event| event.get("type").and_then(Value::as_str) != Some(MEMBERSHIP))
                    .collect();
                for event in &kept {
                    self.note_member(event);
                }
                self.begun = true;
                let (members, memberships) = self.differences(roster);
                kept.extend(members);
                kept.extend(memberships);
                *state = kept;
                let mut out = vec![Out::Widget(message.to_string())];
                out.extend(self.keys(roster, now));
                out
            }
            "send_event" => {
                let kind = text(&message, "/data/type").map(str::to_owned);
                if kind.as_deref() == Some(MEMBERSHIP) {
                    // A timeline event: given as the roster has it, never as
                    // state.
                    let projected = roster.and_then(|roster| {
                        message
                            .get("data")
                            .cloned()
                            .and_then(|event| roster.projected(event))
                    });
                    let Some(projected) = projected else {
                        return self.step(roster, now);
                    };
                    message["data"] = projected;
                }
                let mut out = vec![Out::Widget(message.to_string())];
                if matches!(kind.as_deref(), Some(MEMBERSHIP | MEMBER)) {
                    out.extend(self.step(roster, now));
                }
                out
            }
            "send_to_device" => {
                let verdict = match roster {
                    Some(roster) => call_scope::incoming(&message, &self.room_id, roster.devices()),
                    None => Incoming::Wait,
                };
                match verdict {
                    Incoming::Pass => vec![Out::Widget(message.to_string())],
                    Incoming::Wait => {
                        self.early.push_back(Early {
                            deadline: now + KEY_WAIT_MS,
                            message,
                        });
                        while self.early.len() > KEYS_WAITING {
                            self.early.pop_front();
                        }
                        Vec::new()
                    }
                    Incoming::Drop => Vec::new(),
                }
            }
            _ => vec![Out::Widget(message.to_string())],
        }
    }

    /// A step with nothing new from the driver: the member list came in, a
    /// tick. Publishes what differs, as a state update of its own, and sends
    /// the keys that are due.
    pub(crate) fn step(&mut self, roster: Option<&Roster>, now: u64) -> Vec<Out> {
        self.look_at = None;
        let (members, memberships) = self.differences(roster);
        let mut out = Vec::new();
        if !memberships.is_empty() {
            let mut state = members;
            state.extend(memberships);
            out.push(Out::Widget(
                json!({
                    "api": "toWidget",
                    "widgetId": self.widget_id,
                    "requestId": crate::util::random_id(),
                    "action": "update_state",
                    "data": { "state": state },
                })
                .to_string(),
            ));
        }
        out.extend(self.keys(roster, now));
        out
    }

    /// Takes in a member event the widget is given in a state update.
    fn note_member(&mut self, event: &Value) {
        if event.get("type").and_then(Value::as_str) != Some(MEMBER) {
            return;
        }
        let Some(user) = text(event, "/state_key") else {
            return;
        };
        if text(event, "/content/membership") == Some("join") {
            self.joined.insert(user.to_owned());
        } else {
            self.joined.remove(user);
        }
    }

    /// What the widget is to be given in a state update now: the member
    /// events of senders it does not know joined, then the call memberships
    /// that differ from what it was given, each naming the room. Counted as
    /// given. Nothing without a roster, or before the widget is there.
    fn differences(&mut self, roster: Option<&Roster>) -> (Vec<Value>, Vec<Value>) {
        let Some(roster) = roster else {
            self.behind = true;
            return Default::default();
        };
        self.behind = false;
        self.lacking.clone_from(&roster.lacking);
        if !self.begun {
            return Default::default();
        }
        let mut members = Vec::new();
        let mut memberships = Vec::new();
        for event in &roster.events {
            let Some(key) = event.get("state_key").and_then(Value::as_str) else {
                continue;
            };
            let Some(now) = roster.projected(event.clone()) else {
                continue;
            };
            if self.given.get(key) == Some(&now) {
                continue;
            }
            let counts = now
                .get("content")
                .and_then(Value::as_object)
                .is_some_and(|content| !content.is_empty());
            if counts
                && let Some(sender) = text(&now, "/sender")
                && !self.joined.contains(sender)
            {
                // Counting means joined in this roster.
                let Some(member) = roster.members.get(sender) else {
                    continue;
                };
                let mut member = member.clone();
                member["room_id"] = Value::from(self.room_id.as_str());
                members.push(member);
                self.joined.insert(sender.to_owned());
            }
            self.given.insert(key.to_owned(), now.clone());
            let mut now = now;
            now["room_id"] = Value::from(self.room_id.as_str());
            memberships.push(now);
        }
        (members, memberships)
    }

    /// The keys due now, with a roster: those that waited for a device now in
    /// the call, to the widget or to the devices. A key whose device left the
    /// call is dropped, and one that waited too long for its device.
    fn keys(&mut self, roster: Option<&Roster>, now: u64) -> Vec<Out> {
        let lacking = roster.is_some_and(|roster| !roster.lacking.is_empty());
        self.outgoing.retain_mut(|key| {
            if roster.is_some_and(|roster| roster.has(&key.recipient)) {
                key.until = None;
                return true;
            }
            match key.until {
                None => roster.is_none(),
                Some(_) if lacking => {
                    key.until = Some(now + KEY_WAIT_MS);
                    true
                }
                Some(until) => until >= now,
            }
        });
        if lacking {
            for key in &mut self.early {
                key.deadline = now + KEY_WAIT_MS;
            }
        }
        self.early.retain(|key| key.deadline >= now);
        let Some(roster) = roster else {
            self.behind = true;
            return Vec::new();
        };
        let mut out = Vec::new();
        let room_id = self.room_id.clone();
        self.early.retain(|key| {
            match call_scope::incoming(&key.message, &room_id, roster.devices()) {
                Incoming::Pass => {
                    let mut message = key.message.clone();
                    message["requestId"] = Value::from(crate::util::random_id());
                    out.push(Out::Widget(message.to_string()));
                    false
                }
                Incoming::Wait => true,
                Incoming::Drop => false,
            }
        });
        // The same key goes to all its devices at once.
        let mut sends: Vec<(String, String, Value, serde_json::Map<String, Value>)> = Vec::new();
        for key in &mut self.outgoing {
            if key.sending.is_some() || key.not_before > now || !roster.has(&key.recipient) {
                continue;
            }
            let same = |(_, kind, content, _): &(_, String, Value, _)| {
                *kind == key.kind && *content == key.content
            };
            let index = sends.iter().position(same).unwrap_or_else(|| {
                let id = crate::util::random_id();
                sends.push((
                    id,
                    key.kind.clone(),
                    key.content.clone(),
                    Default::default(),
                ));
                sends.len() - 1
            });
            let (id, _, _, messages) = &mut sends[index];
            let (user, device) = &key.recipient;
            let devices = messages.entry(user.clone()).or_insert_with(|| json!({}));
            devices[device] = key.content.clone();
            key.sending = Some(id.clone());
            key.sent_at = now;
        }
        for (id, kind, _, messages) in sends {
            out.push(Out::Driver(
                json!({
                    "api": "fromWidget",
                    "widgetId": self.widget_id,
                    "requestId": id,
                    "action": "send_to_device",
                    "data": {
                        "type": kind,
                        "encrypted": true,
                        NOT_AFTER: now + KEY_WAIT_MS,
                        "messages": messages,
                    },
                })
                .to_string(),
            ));
            self.asked.insert(id);
        }
        out
    }

    /// Takes in the driver's answer to a request: one of the widget's, or a
    /// send of a key made here.
    fn answered(&mut self, answer: Value, roster: Option<&Roster>, now: u64) -> Vec<Out> {
        let id = text(&answer, "/requestId").unwrap_or_default().to_owned();
        if self.asked.remove(&id) {
            let failed = answer.pointer("/response/error").is_some();
            let listed_at = self.listed_at;
            self.outgoing.retain_mut(|key| {
                if key.sending.as_deref() != Some(id.as_str()) {
                    return true;
                }
                key.sending = None;
                let (user, device) = &key.recipient;
                if failed || names(&answer, "failures", user, device) {
                    key.not_before = if listed_at.is_some_and(|at| at >= key.sent_at) {
                        now
                    } else {
                        now + RETRY_AFTER_MS[key.attempts.min(RETRY_AFTER_MS.len() - 1)]
                    };
                    key.attempts += 1;
                    return true;
                }
                // The check knows better than the roster here: not at once
                // again.
                key.not_before = key.sent_at + RETRY_AFTER_MS[0];
                names(&answer, "omitted", user, device)
            });
            return self.keys(roster, now);
        }
        let mut answer = answer;
        let action = text(&answer, "/action").unwrap_or_default().to_owned();
        let mut out = Vec::new();
        if action == "send_to_device" {
            self.wait_for_devices(&answer, now);
            out.extend(self.keys(roster, now));
        }
        if action == "org.matrix.msc2876.read_events"
            && let Some(Value::Array(events)) = answer.pointer_mut("/response/events")
        {
            // History: what holds its key now, as the roster has it, and
            // never counted as given. Without a roster, no membership.
            let read = std::mem::take(events);
            *events = read
                .into_iter()
                .filter_map(|event| {
                    if event.get("type").and_then(Value::as_str) != Some(MEMBERSHIP) {
                        return Some(event);
                    }
                    roster?.projected(event)
                })
                .collect();
        }
        out.insert(0, Out::Widget(answer.to_string()));
        out
    }

    /// Keeps a key for each device the widget's send `answer` left out or
    /// could not reach, every named device when it failed as a whole, in
    /// place of an earlier key for that device.
    fn wait_for_devices(&mut self, answer: &Value, now: u64) {
        let Some(messages) = answer.pointer("/data/messages").and_then(Value::as_object) else {
            return;
        };
        let kind = text(answer, "/data/type").unwrap_or_default().to_owned();
        let whole = answer.pointer("/response/error").is_some();
        for (user, devices) in messages {
            let Some(devices) = devices.as_object() else {
                continue;
            };
            for (device, content) in devices {
                let of_device = |key: &Outgoing| {
                    key.kind == kind && key.recipient.0 == *user && key.recipient.1 == *device
                };
                // An answer may come after that to a later send.
                if self
                    .outgoing
                    .iter()
                    .any(|key| of_device(key) && earlier(content, &key.content))
                {
                    continue;
                }
                self.outgoing.retain(|key| !of_device(key));
                let failed = whole || names(answer, "failures", user, device);
                if !failed && !names(answer, "omitted", user, device) {
                    continue;
                }
                self.outgoing.push_back(Outgoing {
                    recipient: (user.clone(), device.clone()),
                    kind: kind.clone(),
                    content: content.clone(),
                    until: Some(now + KEY_WAIT_MS),
                    not_before: if failed { now + RETRY_AFTER_MS[0] } else { now },
                    attempts: usize::from(failed),
                    sent_at: now,
                    sending: None,
                });
            }
        }
    }
}

/// Whether the answer to a send lists the device under `field`.
fn names(answer: &Value, field: &str, user: &str, device: &str) -> bool {
    answer
        .pointer(&format!("/response/{field}"))
        .and_then(|named| named.get(user))
        .and_then(Value::as_array)
        .is_some_and(|devices| devices.iter().any(|d| d.as_str() == Some(device)))
}

/// Whether the media key in `content` was made before the one in `than`, by
/// their indexes, which start anew after 255.
fn earlier(content: &Value, than: &Value) -> bool {
    let index = |content: &Value| {
        ["/media_key/index", "/keys/index"]
            .iter()
            .find_map(|field| content.pointer(field)?.as_u64())
    };
    match (index(content), index(than)) {
        (Some(index), Some(than)) => (1..128).contains(&(than.wrapping_sub(index) % 256)),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::{call_scope::Scope, membership::own_key};

    const ROOM: &str = "!call:example.org";
    const WIDGET: &str = "widget";
    const BOB: &str = "@bob:example.org";
    const BOB_DEVICE: &str = "BOBDEVICE";

    fn now() -> u64 {
        u64::from(matrix_sdk::ruma::MilliSecondsSinceUnixEpoch::now().0)
    }

    fn membership(id: &str, sender: &str, key: &str, device: &str, received: u64) -> Value {
        json!({
            "type": MEMBERSHIP,
            "event_id": id,
            "sender": sender,
            "state_key": key,
            "origin_server_ts": received,
            "content": {
                "application": "m.call",
                "call_id": "",
                "scope": "m.room",
                "device_id": device,
                "expires": 3_600_000,
                "focus_active": { "type": "livekit", "focus_selection": "oldest_membership" },
                "foci_preferred": [],
            },
        })
    }

    fn member(user: &str, membership: &str) -> Value {
        json!({
            "type": MEMBER,
            "event_id": format!("$member-{user}-{membership}"),
            "sender": user,
            "state_key": user,
            "content": { "membership": membership },
        })
    }

    fn state(events: Vec<Value>, joined: &[&str]) -> CallState {
        let members: HashMap<String, Value> = joined
            .iter()
            .map(|user| ((*user).to_owned(), member(user, "join")))
            .collect();
        CallState {
            events,
            joined: members.keys().cloned().collect::<BTreeSet<_>>(),
            members,
            unknown: BTreeSet::new(),
        }
    }

    fn roster(events: Vec<Value>, joined: &[&str]) -> Roster {
        Roster::new(state(events, joined), true)
    }

    fn bob_in(t: u64) -> Roster {
        roster(
            vec![membership("$a", BOB, &bob_key(), BOB_DEVICE, t)],
            &[BOB],
        )
    }

    fn bob_key() -> String {
        own_key(BOB, BOB_DEVICE, "11")
    }

    fn update(state: Vec<Value>) -> Value {
        json!({
            "api": "toWidget", "widgetId": WIDGET, "requestId": "driver-1",
            "action": "update_state", "data": { "state": state },
        })
    }

    fn widget(out: &[Out]) -> Vec<Value> {
        out.iter()
            .filter_map(|out| match out {
                Out::Widget(message) => Some(serde_json::from_str(message).unwrap()),
                Out::Driver(_) => None,
            })
            .collect()
    }

    fn driver(out: &[Out]) -> Vec<Value> {
        out.iter()
            .filter_map(|out| match out {
                Out::Driver(message) => Some(serde_json::from_str(message).unwrap()),
                Out::Widget(_) => None,
            })
            .collect()
    }

    fn state_of(message: &Value) -> Vec<Value> {
        message["data"]["state"]
            .as_array()
            .cloned()
            .unwrap_or_default()
    }

    /// A cold join: the member list comes in after the driver's first state
    /// update, so the membership first counts for nothing; once it is in, the
    /// widget gets the sender's join and then the membership, naming the
    /// room. A read that fails between keeps the correction for the next.
    #[test]
    fn a_late_member_list_publishes_the_join_and_the_membership() {
        let t = now();
        let joined = membership("$a", BOB, &bob_key(), BOB_DEVICE, t);
        let mut bridge = Bridge::new(WIDGET, ROOM);

        let cold = roster(vec![joined.clone()], &[]);
        let out = bridge.driver_said(update(vec![joined.clone()]), Some(&cold), t);
        let first = &widget(&out)[0];
        assert_eq!(state_of(first).len(), 1);
        assert_eq!(
            state_of(first)[0]["content"],
            json!({}),
            "not in the call yet"
        );

        // The member list came in, but the read failed: nothing changes.
        assert!(bridge.step(None, t).is_empty());
        assert!(bridge.wants_tick(), "looked at again");

        // Bob counts as joined, but his member event could not be read:
        // the membership waits for it, and is not counted as given.
        let mut unread = state(vec![joined.clone()], &[BOB]);
        unread.members.clear();
        let unread = Roster::new(unread, true);
        assert!(widget(&bridge.step(Some(&unread), t)).is_empty());

        let warm = roster(vec![joined.clone()], &[BOB]);
        let out = bridge.step(Some(&warm), t);
        let given = widget(&out);
        assert_eq!(given.len(), 1);
        let state = state_of(&given[0]);
        assert_eq!(state.len(), 2);
        assert_eq!(state[0]["type"], MEMBER);
        assert_eq!(state[0]["state_key"], BOB);
        assert_eq!(state[0]["room_id"], ROOM);
        assert_eq!(state[1]["event_id"], "$a");
        assert_eq!(state[1]["content"]["device_id"], BOB_DEVICE);
        assert_eq!(state[1]["room_id"], ROOM);

        // Given once: nothing more.
        assert!(bridge.step(Some(&warm), t).is_empty());
        assert!(!bridge.wants_tick());
    }

    /// The member list may come before the widget has loaded: who is in the
    /// call then is still to be given.
    #[test]
    fn nothing_is_given_before_the_widget_is_there() {
        let t = now();
        let bob_in = bob_in(t);
        let mut bridge = Bridge::new(WIDGET, ROOM);
        assert!(bridge.list_came(Some(&bob_in), t).is_empty());
        assert!(bridge.step(Some(&bob_in), t).is_empty());
        let out = bridge.driver_said(update(vec![]), Some(&bob_in), t);
        let given = widget(&out);
        let state = state_of(&given[0]);
        assert_eq!(state.len(), 2);
        assert_eq!(state[1]["content"]["device_id"], BOB_DEVICE);
    }

    /// A device with a membership under two keys counts once, by the newer:
    /// when a newer one under the other key comes, the widget is given both
    /// changes in one update.
    #[test]
    fn a_device_switching_keys_is_given_both_changes() {
        let t = now();
        let short = format!("{BOB}_{BOB_DEVICE}_m.call");
        let long = bob_key();
        let first = membership("$1", BOB, &short, BOB_DEVICE, t);
        let mut bridge = Bridge::new(WIDGET, ROOM);
        let out = bridge.driver_said(
            update(vec![member(BOB, "join"), first.clone()]),
            Some(&roster(vec![first.clone()], &[BOB])),
            t,
        );
        let state = state_of(&widget(&out)[0]);
        assert_eq!(state.last().unwrap()["content"]["device_id"], BOB_DEVICE);

        let second = membership("$2", BOB, &long, BOB_DEVICE, t + 1);
        let both = roster(vec![first.clone(), second.clone()], &[BOB]);
        let out = bridge.driver_said(update(vec![second.clone()]), Some(&both), t + 1);
        let state = state_of(&widget(&out)[0]);
        let by_key: HashMap<&str, &Value> = state
            .iter()
            .map(|event| (event["state_key"].as_str().unwrap(), &event["content"]))
            .collect();
        assert_eq!(by_key.len(), 2, "{state:?}");
        assert_eq!(*by_key[short.as_str()], json!({}));
        assert_eq!(by_key[long.as_str()]["device_id"], BOB_DEVICE);
    }

    /// A membership the widget sees in the timeline, or reads, is not state
    /// it has: the next state update still carries it.
    #[test]
    fn a_timeline_event_or_a_read_is_never_counted_as_given() {
        let t = now();
        let joined = membership("$a", BOB, &bob_key(), BOB_DEVICE, t);
        let full = roster(vec![joined.clone()], &[BOB]);
        let mut bridge = Bridge::new(WIDGET, ROOM);
        bridge.driver_said(
            update(vec![member(BOB, "join")]),
            Some(&roster(vec![], &[BOB])),
            t,
        );

        let timeline = json!({
            "api": "toWidget", "widgetId": WIDGET, "requestId": "driver-2",
            "action": "send_event", "data": joined.clone(),
        });
        let out = bridge.driver_said(timeline, Some(&full), t);
        let given = widget(&out);
        assert_eq!(given[0]["action"], "send_event");
        // The step after it publishes it as state.
        assert_eq!(given.len(), 2);
        assert_eq!(state_of(&given[1])[0]["event_id"], "$a");

        let mut other = Bridge::new(WIDGET, ROOM);
        let read = json!({
            "api": "fromWidget", "widgetId": WIDGET, "requestId": "read",
            "action": "org.matrix.msc2876.read_events",
            "data": { "type": MEMBERSHIP },
            "response": { "events": [joined.clone()] },
        });
        let out = other.driver_said(read, Some(&full), t);
        assert_eq!(widget(&out)[0]["response"]["events"][0]["event_id"], "$a");
        let out = other.driver_said(update(vec![]), Some(&full), t);
        assert_eq!(state_of(&widget(&out)[0]).last().unwrap()["event_id"], "$a");
    }

    fn key_send(id: &str, devices: &[(&str, &str)]) -> Value {
        let mut messages = serde_json::Map::new();
        for (user, device) in devices {
            messages
                .entry(user.to_string())
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .unwrap()
                .insert(
                    device.to_string(),
                    json!({ "keys": [{ "index": 0, "key": "k" }], "room_id": ROOM }),
                );
        }
        json!({
            "api": "fromWidget", "widgetId": WIDGET, "requestId": id,
            "action": "send_to_device",
            "data": { "type": "io.element.call.encryption_keys", "encrypted": true, "messages": messages },
        })
    }

    fn answered(mut request: Value, response: Value) -> Value {
        request["response"] = response;
        request
    }

    /// The driver's answer naming Bob's device as left out, before Bob's
    /// membership is in the roster: the key goes to that device alone once it
    /// is, once.
    #[test]
    fn a_key_left_out_goes_once_to_its_device_once_it_is_in_the_call() {
        let t = now();
        let mut bridge = Bridge::new(WIDGET, ROOM);
        let empty = roster(vec![], &[]);
        let answer = answered(
            key_send("frame-1", &[(BOB, BOB_DEVICE)]),
            json!({ "omitted": { BOB: [BOB_DEVICE] } }),
        );
        let out = bridge.driver_said(answer, Some(&empty), t);
        assert_eq!(widget(&out).len(), 1, "the widget gets its answer");
        assert!(driver(&out).is_empty(), "Bob is not in the call");

        let bob_in = roster(
            vec![membership("$a", BOB, &bob_key(), BOB_DEVICE, t)],
            &[BOB],
        );
        let out = bridge.step(Some(&bob_in), t + 5_000);
        let sends = driver(&out);
        assert_eq!(sends.len(), 1);
        assert_eq!(
            sends[0]["data"]["messages"][BOB].as_object().unwrap().len(),
            1
        );
        assert!(sends[0]["data"]["messages"][BOB][BOB_DEVICE].is_object());
        assert_eq!(sends[0]["data"][NOT_AFTER], t + 5_000 + KEY_WAIT_MS);
        assert_ne!(sends[0]["requestId"], "frame-1");

        // While it is sent, and after it went, nothing more.
        assert!(driver(&bridge.step(Some(&bob_in), t + 6_000)).is_empty());
        let reply = answered(sends[0].clone(), json!({}));
        let out = bridge.driver_said(reply, Some(&bob_in), t + 7_000);
        assert!(
            out.is_empty(),
            "the answer to a send made here is not the widget's"
        );
        assert!(driver(&bridge.step(Some(&bob_in), t + 8_000)).is_empty());
        assert!(!bridge.wants_tick());
    }

    /// The other order: Bob's membership is in the roster by the time the
    /// answer leaving him out comes. The answer itself sends the key, with no
    /// further room event.
    #[test]
    fn a_key_left_out_of_a_device_already_in_the_call_goes_at_the_answer() {
        let t = now();
        let mut bridge = Bridge::new(WIDGET, ROOM);
        let bob_in = roster(
            vec![membership("$a", BOB, &bob_key(), BOB_DEVICE, t)],
            &[BOB],
        );
        let answer = answered(
            key_send("frame-1", &[(BOB, BOB_DEVICE)]),
            json!({ "omitted": { BOB: [BOB_DEVICE] } }),
        );
        let out = bridge.driver_said(answer, Some(&bob_in), t);
        assert_eq!(widget(&out).len(), 1);
        let sends = driver(&out);
        assert_eq!(sends.len(), 1);
        assert!(sends[0]["data"]["messages"][BOB][BOB_DEVICE].is_object());
    }

    fn key(index: u64) -> Value {
        let mut send = key_send("frame", &[(BOB, BOB_DEVICE)]);
        send["data"]["messages"][BOB][BOB_DEVICE]["keys"] = json!({ "index": index, "key": "k" });
        send
    }

    fn refused() -> Value {
        json!({ "error": { "message": "the room's members could not be read" } })
    }

    /// The indexes of the keys sent.
    fn sent(out: &[Out]) -> Vec<Value> {
        driver(out)
            .iter()
            .map(|send| send["data"]["messages"][BOB][BOB_DEVICE]["keys"]["index"].clone())
            .collect()
    }

    /// The homeserver refuses the member list for ten minutes: the key is
    /// tried all that time, no more often than every 15 seconds after the
    /// first tries, and goes the moment the list comes.
    #[test]
    fn a_key_is_tried_until_its_device_has_it() {
        let t = now();
        let mut bridge = Bridge::new(WIDGET, ROOM);
        let bob_in = bob_in(t);
        bridge.driver_said(answered(key(0), refused()), Some(&bob_in), t);
        let mut tried = Vec::new();
        for at in (0..600_000).step_by(TICK_MS as usize) {
            for send in driver(&bridge.step(Some(&bob_in), t + at)) {
                tried.push(at);
                bridge.driver_said(answered(send, refused()), Some(&bob_in), t + at + 50);
            }
        }
        assert_eq!(tried[..3], [2_000, 12_000, 28_000]);
        assert!(*tried.last().unwrap() > 580_000, "{tried:?}");
        assert!(tried.len() <= 2 + 600 / 15, "{tried:?}");

        let at = t + *tried.last().unwrap() + 1_000;
        let sends = driver(&bridge.list_came(Some(&bob_in), at));
        assert_eq!(sends.len(), 1);
        // A send that failed before the list came goes again at once.
        let again = answered(sends[0].clone(), refused());
        let sends = driver(&bridge.driver_said(again, Some(&bob_in), at + 50));
        assert_eq!(sends.len(), 1);
        let reply = answered(sends[0].clone(), json!({}));
        assert!(
            bridge
                .driver_said(reply, Some(&bob_in), at + 100)
                .is_empty()
        );
        assert!(!bridge.wants_tick());
    }

    #[test]
    fn a_key_of_a_device_that_left_is_dropped() {
        let t = now();
        let mut bridge = Bridge::new(WIDGET, ROOM);
        let bob_in = bob_in(t);
        bridge.driver_said(answered(key(0), refused()), Some(&bob_in), t);
        let sends = driver(&bridge.step(Some(&bob_in), t + 2_000));
        bridge.step(Some(&roster(vec![], &[])), t + 3_000);
        assert!(!bridge.wants_tick());
        // The answer to its last send is nobody's.
        let late = answered(sends[0].clone(), refused());
        assert!(
            bridge
                .driver_said(late, Some(&bob_in), t + 4_000)
                .is_empty()
        );
        assert!(!bridge.wants_tick());
    }

    #[test]
    fn a_newer_key_takes_the_place_of_one_that_waits() {
        let t = now();
        let mut bridge = Bridge::new(WIDGET, ROOM);
        let bob_in = bob_in(t);
        let said = |bridge: &mut Bridge, index, response| {
            bridge.driver_said(answered(key(index), response), Some(&bob_in), t);
        };
        said(&mut bridge, 254, refused());
        said(&mut bridge, 255, refused());
        said(&mut bridge, 0, refused());
        // Answered later than the one after it.
        said(&mut bridge, 255, refused());
        assert_eq!(sent(&bridge.step(Some(&bob_in), t + 2_000)), [0]);
        said(&mut bridge, 1, json!({}));
        assert!(!bridge.wants_tick());
    }

    /// Who is not in the call within a minute gets no key, unless nothing
    /// says whether they are in the room.
    #[test]
    fn a_key_waits_a_minute_for_a_device_to_come() {
        let t = now();
        let empty = roster(vec![], &[]);
        let unsure = || {
            let events = vec![membership("$a", BOB, &bob_key(), BOB_DEVICE, t)];
            let mut state = state(events, &[]);
            state.unknown.insert(BOB.to_owned());
            state
        };
        for (waits, roster) in [
            (false, &empty),
            (true, &Roster::new(unsure(), false)),
            // The list has nothing of them either.
            (false, &Roster::new(unsure(), true)),
        ] {
            let mut bridge = Bridge::new(WIDGET, ROOM);
            bridge.driver_said(answered(key(0), refused()), Some(roster), t);
            bridge.driver_said(key_from(BOB, BOB_DEVICE), Some(roster), t);
            // The keys that go to the devices, and to the widget.
            let keys = |out: &[Out]| {
                let given = widget(out);
                let given = given.iter().filter(|m| m["action"] == "send_to_device");
                (sent(out).len(), given.count())
            };
            let out = bridge.step(Some(roster), t + KEY_WAIT_MS);
            assert_eq!(keys(&out), (0, 0));
            assert!(bridge.wants_tick());
            bridge.step(Some(roster), t + KEY_WAIT_MS + 1);
            assert_eq!(bridge.wants_tick(), waits);
            assert_eq!(bridge.lacking().contains(BOB), waits);
            let out = bridge.list_came(Some(&bob_in(t)), t + 2 * KEY_WAIT_MS);
            assert_eq!(keys(&out), (usize::from(waits), usize::from(waits)));
        }
    }

    /// What else happens does not put the next look off.
    #[test]
    fn the_next_look_comes_whatever_else_happens() {
        let t = now();
        let look = |ms| Some(Duration::from_millis(ms));
        let mut bridge = Bridge::new(WIDGET, ROOM);
        assert_eq!(bridge.next_look(t), None);
        let bob_in = bob_in(t);
        bridge.driver_said(answered(key(0), refused()), Some(&bob_in), t);
        assert_eq!(bridge.next_look(t), look(2_000));
        assert_eq!(bridge.next_look(t + 1_500), look(500));
        assert_eq!(bridge.next_look(t + 2_500), look(0));
        bridge.step(None, t + 2_500);
        assert_eq!(bridge.next_look(t + 2_500), look(2_000));
        // The clock is set back.
        assert_eq!(bridge.next_look(t - 900_000), look(2_000));
    }

    /// The driver's check may leave out a device the roster has, for as long
    /// as the two differ: the key is not sent again and again meanwhile.
    #[test]
    fn a_key_left_out_at_once_waits_before_it_goes_again() {
        let t = now();
        let mut bridge = Bridge::new(WIDGET, ROOM);
        let bob_in = roster(
            vec![membership("$a", BOB, &bob_key(), BOB_DEVICE, t)],
            &[BOB],
        );
        let left_out = || json!({ "omitted": { BOB: [BOB_DEVICE] } });
        let first = answered(key_send("frame-1", &[(BOB, BOB_DEVICE)]), left_out());
        let sends = driver(&bridge.driver_said(first, Some(&bob_in), t));
        let again = answered(sends[0].clone(), left_out());
        assert!(driver(&bridge.driver_said(again, Some(&bob_in), t + 10)).is_empty());
        assert!(bridge.wants_tick());
        let sends = driver(&bridge.step(Some(&bob_in), t + RETRY_AFTER_MS[0]));
        assert_eq!(sends.len(), 1);
    }

    /// An answer comes as late as the line is slow, and counts like any
    /// other: what did not arrive is sent again, what did is not, and the
    /// answer to a send made here lets the next one go.
    #[test]
    fn a_late_answer_counts_like_any_other() {
        let t = now();
        let bob_in = bob_in(t);
        let left_out = || json!({ "omitted": { BOB: [BOB_DEVICE] } });
        for (response, again) in [(refused(), true), (left_out(), true), (json!({}), false)] {
            let mut bridge = Bridge::new(WIDGET, ROOM);
            let late = t + 25_000;
            let mut out = bridge.driver_said(answered(key(0), response), Some(&bob_in), late);
            out.extend(bridge.step(Some(&bob_in), late + RETRY_AFTER_MS[0]));
            assert_eq!(sent(&out), if again { vec![json!(0)] } else { vec![] });
            assert_eq!(bridge.wants_tick(), again);
            let Some(send) = driver(&out).pop() else {
                continue;
            };
            // It is under way for as long as it takes, and no other beside it.
            for at in (4_000..40_000).step_by(TICK_MS as usize) {
                assert!(driver(&bridge.step(Some(&bob_in), late + at)).is_empty());
            }
            bridge.driver_said(answered(send, json!({})), Some(&bob_in), late + 40_000);
            assert!(driver(&bridge.step(Some(&bob_in), late + 60_000)).is_empty());
            assert!(!bridge.wants_tick());
        }
    }

    /// Once the call was left no key waits any more, whether it did as the
    /// widget left or its send ends only after that, even after the widget
    /// came back. The keys it makes then are sent again like any.
    #[test]
    fn a_key_from_before_the_call_was_left_is_not_sent_again() {
        let t = now();
        let bob_in = bob_in(t);
        let mut bridge = Bridge::new(WIDGET, ROOM);
        let failed = |id: &str, index: u64| {
            let mut answer = answered(key(index), refused());
            answer["requestId"] = json!(id);
            answer
        };
        // One waits, and one that waited is under way.
        bridge.key_answered(failed("a", 0), true, Some(&bob_in), t);
        let mut under_way = bridge.step(Some(&bob_in), t + 2_000);
        assert_eq!(sent(&under_way), [0]);
        let send = driver(&under_way).remove(0);

        bridge.leaves_seen(1, &mut under_way);
        assert!(
            driver(&under_way).is_empty(),
            "one that was due does not go"
        );
        assert!(!bridge.wants_tick());
        let out = bridge.key_answered(answered(send, refused()), false, Some(&bob_in), t + 3_000);
        assert!(
            out.is_empty(),
            "the answer to a send made here is not the widget's"
        );
        // Of the widget's own that ends now, the widget alone hears.
        let out = bridge.key_answered(failed("b", 1), false, Some(&bob_in), t + 4_000);
        assert_eq!(widget(&out).len(), 1);
        assert!(!bridge.wants_tick());
        assert!(driver(&bridge.step(Some(&bob_in), t + 60_000)).is_empty());

        bridge.key_answered(failed("c", 2), true, Some(&bob_in), t + 61_000);
        assert_eq!(sent(&bridge.step(Some(&bob_in), t + 70_000)), [2]);
    }

    /// The widget leaves and comes back, and the answers to both are lost: the
    /// first the bridge hears after that is that a key did not go out. One
    /// made since is sent again, one from before is not.
    #[test]
    fn a_leave_nobody_heard_of_takes_only_the_keys_from_before_it() {
        let t = now();
        let bob_in = bob_in(t);
        let ask = |scope: &mut Scope, request: &Value| {
            let action = call_scope::read(request, WIDGET).unwrap();
            scope.asked(&action, text(request, "/requestId").unwrap());
        };
        let key_send = |id: &str, index: u64| {
            let mut request = key(index);
            request["requestId"] = json!(id);
            request
        };
        let member = |content: Value| {
            json!({
                "api": "fromWidget", "widgetId": WIDGET, "requestId": "member",
                "action": "send_event",
                "data": { "type": MEMBERSHIP, "state_key": bob_key(), "content": content },
            })
        };
        // As the call takes in an answer of the driver.
        let hear = |scope: &mut Scope, bridge: &mut Bridge, answer: Value, at: u64| {
            bridge.leaves_seen(scope.leaves(), &mut Vec::new());
            let of_use = scope.key_answered(text(&answer, "/requestId").unwrap());
            let mut out = bridge.key_answered(answer, of_use, Some(&bob_in), at);
            bridge.leaves_seen(scope.leaves(), &mut out);
            out
        };
        for (first, again) in [("since", vec![json!(1)]), ("before", vec![])] {
            let (mut scope, mut bridge) = (Scope::default(), Bridge::new(WIDGET, ROOM));
            // One waits already as the widget leaves.
            ask(&mut scope, &key_send("waits", 5));
            let waits = answered(key_send("waits", 5), refused());
            hear(&mut scope, &mut bridge, waits, t);
            assert!(bridge.wants_tick());

            ask(&mut scope, &key_send("before", 0));
            ask(&mut scope, &member(json!({})));
            ask(&mut scope, &member(json!({ "application": "m.call" })));
            ask(&mut scope, &key_send("since", 1));
            let index = u64::from(first == "since");
            let answer = answered(key_send(first, index), refused());
            let out = hear(&mut scope, &mut bridge, answer, t + 1_000);
            assert_eq!(widget(&out).len(), 1, "the widget hears of it");
            assert_eq!(sent(&bridge.step(Some(&bob_in), t + 30_000)), again);
        }
    }

    /// Two keys made one after the other, the first of which fails late: it
    /// never takes the place of the second. Where that has arrived already,
    /// the first still goes: each is kept by its index, and what was locked
    /// with it may still be on its way.
    #[test]
    fn a_key_that_fails_late_takes_no_newer_ones_place() {
        let t = now();
        let bob_in = bob_in(t);
        let mut waiting = Bridge::new(WIDGET, ROOM);
        waiting.driver_said(answered(key(1), refused()), Some(&bob_in), t);
        waiting.driver_said(answered(key(0), refused()), Some(&bob_in), t + 1_000);
        assert_eq!(sent(&waiting.step(Some(&bob_in), t + 30_000)), [1]);

        let mut arrived = Bridge::new(WIDGET, ROOM);
        arrived.driver_said(answered(key(1), json!({})), Some(&bob_in), t);
        arrived.driver_said(answered(key(0), refused()), Some(&bob_in), t + 1_000);
        assert_eq!(sent(&arrived.step(Some(&bob_in), t + 30_000)), [0]);
    }

    /// A send that failed as a whole leaves a key for each device it named,
    /// which go together.
    #[test]
    fn a_failed_send_waits_for_each_device_it_named() {
        let t = now();
        let mut bridge = Bridge::new(WIDGET, ROOM);
        let carol = ("@carol:example.org", "CAROLDEVICE");
        let both = roster(
            vec![
                membership("$a", BOB, &bob_key(), BOB_DEVICE, t),
                membership("$c", carol.0, &own_key(carol.0, carol.1, "11"), carol.1, t),
            ],
            &[BOB, carol.0],
        );
        let answer = answered(
            key_send("frame-1", &[(BOB, BOB_DEVICE), carol]),
            json!({ "error": { "message": "the homeserver could not be reached" } }),
        );
        assert!(
            driver(&bridge.driver_said(answer, Some(&both), t)).is_empty(),
            "after a pause"
        );
        let sends = driver(&bridge.step(Some(&both), t + RETRY_AFTER_MS[0]));
        assert_eq!(sends.len(), 1, "to both at once");
        let messages = &sends[0]["data"]["messages"];
        assert!(messages[BOB][BOB_DEVICE].is_object());
        assert!(messages[carol.0][carol.1].is_object());

        // One of them could not be reached: it alone is tried again.
        let one = answered(
            sends[0].clone(),
            json!({ "failures": { BOB: [BOB_DEVICE] } }),
        );
        assert!(driver(&bridge.driver_said(one, Some(&both), t + 3_000)).is_empty());
        let sends = driver(&bridge.step(Some(&both), t + 30_000));
        assert_eq!(sends.len(), 1);
        let messages = sends[0]["data"]["messages"].as_object().unwrap();
        assert_eq!(messages.keys().collect::<Vec<_>>(), [BOB]);
    }

    fn key_from(sender: &str, device: &str) -> Value {
        json!({
            "api": "toWidget", "widgetId": WIDGET, "requestId": "driver-key",
            "action": "send_to_device",
            "data": {
                "type": "io.element.call.encryption_keys",
                "sender": sender,
                "sender_device": device,
                "content": {
                    "room_id": ROOM,
                    "member": { "claimed_device_id": device },
                    "keys": [{ "index": 0, "key": "k" }],
                },
            },
        })
    }

    /// A key from a device not in the call yet waits for it, then reaches the
    /// widget under an ID of its own; past its deadline it is given up.
    #[test]
    fn a_key_from_a_device_not_in_the_call_yet_waits_for_it() {
        let t = now();
        let mut bridge = Bridge::new(WIDGET, ROOM);
        let empty = roster(vec![], &[]);
        assert!(
            bridge
                .driver_said(key_from(BOB, BOB_DEVICE), Some(&empty), t)
                .is_empty()
        );
        // Without a roster, it waits too.
        assert!(
            bridge
                .driver_said(key_from(BOB, BOB_DEVICE), None, t)
                .is_empty()
        );
        assert!(bridge.wants_tick());
        // A look while the device is still not in the call keeps them.
        assert!(widget(&bridge.step(Some(&empty), t + 500)).is_empty());
        assert!(bridge.wants_tick());

        let bob_in = roster(
            vec![membership("$a", BOB, &bob_key(), BOB_DEVICE, t)],
            &[BOB],
        );
        let out = bridge.step(Some(&bob_in), t + 1_000);
        let given: Vec<Value> = widget(&out)
            .into_iter()
            .filter(|message| message["action"] == "send_to_device")
            .collect();
        assert_eq!(given.len(), 2, "in the order they came");
        assert_ne!(given[0]["requestId"], "driver-key");
        assert_ne!(given[0]["requestId"], given[1]["requestId"]);

        // A key that waited too long is given up.
        bridge.driver_said(key_from(BOB, "OTHERDEVICE"), Some(&bob_in), t);
        assert!(bridge.wants_tick());
        let late = bridge.step(Some(&bob_in), t + KEY_WAIT_MS + 1);
        assert!(
            widget(&late)
                .iter()
                .all(|message| message["action"] != "send_to_device")
        );
        assert!(!bridge.wants_tick());

        // A key that names another room never reaches the widget.
        let mut other = key_from(BOB, BOB_DEVICE);
        other["data"]["content"]["room_id"] = json!("!other:example.org");
        assert!(bridge.driver_said(other, Some(&bob_in), t).is_empty());
    }

    /// The widget's answers to notifications are no one's to read.
    #[test]
    fn answers_to_notifications_are_dropped() {
        for action in NOTIFICATIONS {
            let answer = json!({
                "api": "toWidget", "widgetId": WIDGET, "requestId": "x",
                "action": action, "response": {},
            });
            assert!(answers_notification(&answer), "{action}");
        }
        let capabilities = json!({
            "api": "toWidget", "widgetId": WIDGET, "requestId": "x",
            "action": "capabilities", "response": { "capabilities": [] },
        });
        assert!(!answers_notification(&capabilities));
    }

    #[test]
    fn only_the_calls_own_events_wait_for_the_member_list() {
        let event = |kind: &str| {
            json!({
                "api": "toWidget", "widgetId": WIDGET, "requestId": "x",
                "action": "send_event", "data": { "type": kind },
            })
        };
        assert!(needs_roster(&event(MEMBERSHIP)));
        assert!(needs_roster(&event(MEMBER)));
        assert!(!needs_roster(&event("m.room.message")));
        assert!(!needs_roster(&event("io.element.call.reaction")));
    }
}
