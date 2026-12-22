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
//! - **The keys.** A key that waits has one recipient, one deadline and one
//!   owner, this bridge: a key a send of the widget left out or could not
//!   deliver waits for its device to be in the call and goes to it alone,
//!   through the driver's checked send, which leaves it out past the
//!   deadline ([`NOT_AFTER`]); a key that came from a device not in the call
//!   yet waits for that device and goes to the widget. Request IDs made here
//!   are random: an answer is matched to what it answers by its ID, and
//!   nothing else is read from it.

use std::collections::{HashMap, HashSet, VecDeque};

use serde_json::{Value, json};

use super::{
    call_members::{self, CallDevice, CallState},
    call_scope::{self, Incoming},
    membership::MEMBERSHIP,
};

/// The member event type.
const MEMBER: &str = "m.room.member";
/// The field of a to-device send that carries its deadline to the driver.
pub(crate) const NOT_AFTER: &str = "chat.dirac.not_after";
/// How long a key waits for its device, from the send that left it out or
/// from when it came.
pub(crate) const KEY_WAIT_MS: u64 = 60_000;
/// The most keys that wait, each way: the oldest is given up first.
const KEYS_WAITING: usize = 64;
/// The waits between two attempts to send a key whose send failed.
const RETRY_AFTER_MS: [u64; 3] = [2_000, 5_000, 15_000];
/// How often the bridge looks again while something waits, or a roster
/// could not be read.
pub(crate) const TICK_MS: u64 = 2_000;

/// The room's call as one read of its store found it.
pub(crate) struct Roster {
    events: Vec<Value>,
    members: HashMap<String, Value>,
    devices: Vec<CallDevice>,
    current: HashMap<String, String>,
}

impl Roster {
    pub(crate) fn new(state: CallState) -> Self {
        let devices = state.devices();
        let current = state.current();
        Self {
            events: state.events,
            members: state.members,
            devices,
            current,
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
    deadline: u64,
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
    /// The call memberships the widget last got in a state update, by key,
    /// as it got them.
    given: HashMap<String, Value>,
    /// The users the widget last got a member event of in a state update
    /// that says they joined.
    joined: HashSet<String>,
    outgoing: VecDeque<Outgoing>,
    early: VecDeque<Early>,
    /// A step had no roster: the next tick publishes what it could not.
    behind: bool,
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

fn text<'a>(value: &'a Value, pointer: &str) -> Option<&'a str> {
    value.pointer(pointer).and_then(Value::as_str)
}

impl Bridge {
    pub(crate) fn new(widget_id: &str, room_id: &str) -> Self {
        Self {
            widget_id: widget_id.to_owned(),
            room_id: room_id.to_owned(),
            given: HashMap::new(),
            joined: HashSet::new(),
            outgoing: VecDeque::new(),
            early: VecDeque::new(),
            behind: false,
        }
    }

    /// When the bridge wants to look again, if anything waits.
    pub(crate) fn wants_tick(&self) -> bool {
        self.behind || !self.outgoing.is_empty() || !self.early.is_empty()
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
    /// given. Nothing without a roster.
    fn differences(&mut self, roster: Option<&Roster>) -> (Vec<Value>, Vec<Value>) {
        let Some(roster) = roster else {
            self.behind = true;
            return Default::default();
        };
        self.behind = false;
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
    /// the call, to the widget or to the device. Those past their deadline
    /// are given up, roster or not.
    fn keys(&mut self, roster: Option<&Roster>, now: u64) -> Vec<Out> {
        self.outgoing.retain(|key| key.deadline >= now);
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
        for key in &mut self.outgoing {
            if key.sending.is_some() || key.not_before > now || !roster.has(&key.recipient) {
                continue;
            }
            let id = crate::util::random_id();
            let (user, device) = &key.recipient;
            out.push(Out::Driver(
                json!({
                    "api": "fromWidget",
                    "widgetId": self.widget_id,
                    "requestId": id,
                    "action": "send_to_device",
                    "data": {
                        "type": key.kind,
                        "encrypted": true,
                        NOT_AFTER: key.deadline,
                        "messages": { user: { device: key.content } },
                    },
                })
                .to_string(),
            ));
            key.sending = Some(id);
            key.sent_at = now;
        }
        out
    }

    /// Takes in the driver's answer to a request: one of the widget's, or a
    /// send of a key made here.
    fn answered(&mut self, answer: Value, roster: Option<&Roster>, now: u64) -> Vec<Out> {
        let id = text(&answer, "/requestId").unwrap_or_default().to_owned();
        if let Some(index) = self
            .outgoing
            .iter()
            .position(|key| key.sending.as_deref() == Some(id.as_str()))
        {
            let mut key = self.outgoing.remove(index).expect("found");
            key.sending = None;
            let (user, device) = &key.recipient;
            let named = |field: &str| {
                answer
                    .pointer(&format!("/response/{field}"))
                    .and_then(|named| named.get(user))
                    .and_then(Value::as_array)
                    .is_some_and(|devices| devices.iter().any(|d| d.as_str() == Some(device)))
            };
            let left_out = named("omitted");
            let failed = answer.pointer("/response/error").is_some() || named("failures");
            if failed || left_out {
                if failed {
                    key.not_before =
                        now + RETRY_AFTER_MS[key.attempts.min(RETRY_AFTER_MS.len() - 1)];
                    key.attempts += 1;
                } else {
                    // The check knows better than the roster here: not at
                    // once again.
                    key.not_before = key.sent_at + RETRY_AFTER_MS[0];
                }
                self.outgoing.push_back(key);
            }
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
    /// could not reach, every named device when it failed as a whole.
    fn wait_for_devices(&mut self, answer: &Value, now: u64) {
        let Some(messages) = answer.pointer("/data/messages").and_then(Value::as_object) else {
            return;
        };
        let kind = text(answer, "/data/type").unwrap_or_default().to_owned();
        let whole = answer.pointer("/response/error").is_some();
        let named = |field: &str, user: &str, device: &str| {
            answer
                .pointer(&format!("/response/{field}"))
                .and_then(|named| named.get(user))
                .and_then(Value::as_array)
                .is_some_and(|devices| devices.iter().any(|d| d.as_str() == Some(device)))
        };
        for (user, devices) in messages {
            let Some(devices) = devices.as_object() else {
                continue;
            };
            for (device, content) in devices {
                let failed = whole || named("failures", user, device);
                if !failed && !named("omitted", user, device) {
                    continue;
                }
                self.outgoing.push_back(Outgoing {
                    recipient: (user.clone(), device.clone()),
                    kind: kind.clone(),
                    content: content.clone(),
                    deadline: now + KEY_WAIT_MS,
                    not_before: if failed { now + RETRY_AFTER_MS[0] } else { now },
                    attempts: usize::from(failed),
                    sent_at: now,
                    sending: None,
                });
            }
        }
        while self.outgoing.len() > KEYS_WAITING {
            self.outgoing.pop_front();
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;
    use crate::account::membership::own_key;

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

    fn roster(events: Vec<Value>, joined: &[&str]) -> Roster {
        let members: HashMap<String, Value> = joined
            .iter()
            .map(|user| ((*user).to_owned(), member(user, "join")))
            .collect();
        Roster::new(CallState {
            events,
            joined: members.keys().cloned().collect::<BTreeSet<_>>(),
            members,
        })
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
        let unread = Roster::new(CallState {
            events: vec![joined.clone()],
            joined: [BOB.to_owned()].into_iter().collect(),
            members: HashMap::new(),
        });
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
        let out = other.step(Some(&full), t);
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
    /// is, once, with the deadline of the first send.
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
        assert_eq!(sends[0]["data"][NOT_AFTER], t + KEY_WAIT_MS);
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

    /// A key left out again keeps its first deadline, and past it nothing is
    /// sent; a failed send is tried again after a pause, until then.
    #[test]
    fn a_waiting_key_keeps_one_deadline() {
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
        let sends = driver(&bridge.driver_said(answer, Some(&bob_in), t));
        // Left out again (Bob left meanwhile, for the driver's check).
        let again = answered(
            sends[0].clone(),
            json!({ "omitted": { BOB: [BOB_DEVICE] } }),
        );
        let sends = driver(&bridge.driver_said(again, Some(&bob_in), t + 30_000));
        assert_eq!(sends.len(), 1, "Bob is in the roster");
        assert_eq!(
            sends[0]["data"][NOT_AFTER],
            t + KEY_WAIT_MS,
            "the first deadline"
        );

        // It fails: tried again after a pause.
        let failed = answered(
            sends[0].clone(),
            json!({ "error": { "message": "unreachable" } }),
        );
        assert!(driver(&bridge.driver_said(failed, Some(&bob_in), t + 31_000)).is_empty());
        let sends = driver(&bridge.step(Some(&bob_in), t + 33_500));
        assert_eq!(sends.len(), 1);
        let failed = answered(
            sends[0].clone(),
            json!({ "error": { "message": "unreachable" } }),
        );
        bridge.driver_said(failed, Some(&bob_in), t + 34_000);

        // Past the deadline: given up.
        assert!(driver(&bridge.step(Some(&bob_in), t + KEY_WAIT_MS + 1)).is_empty());
        assert!(!bridge.wants_tick());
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

    /// A send that failed as a whole leaves a key for each device it named.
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
        assert_eq!(sends.len(), 2, "one to each device, alone");
        for send in &sends {
            let messages = send["data"]["messages"].as_object().unwrap();
            assert_eq!(messages.len(), 1);
            assert_eq!(
                messages.values().next().unwrap().as_object().unwrap().len(),
                1
            );
        }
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
