//! Who is in a room's call: one answer for everything that depends on it,
//! the devices a call's keys go to and come from, the transports a token may
//! be asked for, the participants a room shows, and who can ring.
//!
//! A device is in the call when its call membership is unexpired (as the
//! SDK's own active-call check says), is the room's call (application
//! `m.call`, scope `m.room`, the empty call ID), sits under a state key that
//! names the event's sender and the device the content names, and when its
//! sender is joined to the room. Only a session membership (one device per
//! event, as Element Call 0.29 writes and reads them) counts: the legacy
//! form, which lists all of a user's devices in one event, is ignored as
//! Element Call ignores it. Of two memberships for one device, under two
//! forms of its key, the newer one counts.
//!
//! This one list is what the call's widget is given of the room's call
//! memberships ([`projected`]), what the call's keys go to and come from,
//! and what a token may be asked for. The state key
//! checks matter: the auth rules let anyone who may send call memberships
//! write a key starting with `_`, so a key alone proves nothing about whose
//! membership it is. The times a membership gives itself are its sender's
//! word: one made later than the homeserver received it, or that lasts past
//! `MOST_AHEAD` from then, does not count. Nor does one whose LiveKit focus
//! names an address Element Call cannot append its endpoints to
//! ([`addresses_usable`]): the frame would ask that service with them in a
//! query or a fragment, by the same rule that keeps such an address out of
//! the account's own transports.

use std::collections::{BTreeSet, HashMap};

use matrix_sdk::{
    Room,
    deserialized_responses::RawAnySyncOrStrippedState,
    ruma::{
        UserId,
        events::{
            StateEventType,
            call::member::{Application, MembershipData, SessionMembershipData},
        },
    },
};
use serde_json::Value;

use super::{members_told::MembersTold, membership::MEMBERSHIP};
use crate::util::raw_value;

/// How much later than the homeserver received it a membership may say it
/// was made: clocks differ.
const CLOCKS_DIFFER_MS: u64 = 5 * 60 * 1000;
/// How long after the homeserver received it a membership may last: Element
/// Call's four hours, and some more for the membership it writes again
/// before they are over.
const MOST_AHEAD_MS: u64 = 8 * 3_600 * 1000;

/// How long a session membership lasts when it does not say, as Element
/// Call reads one: four hours.
const DEFAULT_EXPIRES_MS: u64 = 4 * 3_600 * 1000;

/// The slot of a room's call, as LiveKit token requests name it.
pub(crate) const ROOM_CALL_SLOT: &str = "m.call#ROOM";

/// One device in a room's call.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct CallDevice {
    pub user_id: String,
    pub device_id: String,
    /// The state key of the membership.
    pub state_key: String,
    /// The membership event, which a ring of the call refers to.
    pub event_id: Option<String>,
    /// The member ID Element Call knows the device by in the call's keys:
    /// the membership's `membershipID`, or else `{user}:{device}`.
    pub member_id: String,
    /// When the homeserver received the membership.
    pub received_ts: u64,
    /// When the device joined, for the order participants are shown in.
    pub joined_ts: u64,
    /// What the device joined for: `audio` or `video`, when it says.
    pub intent: Option<String>,
    /// When the membership expires.
    pub expires_ts: u64,
    /// The LiveKit transports the device advertises: (address, the server
    /// name a token for it is asked from).
    pub transports: Vec<(String, String)>,
}

/// The devices in the call, from the room's call membership events (as the
/// homeserver sent them) and whether a user is joined to the room. The
/// oldest membership first; a device with two memberships counts once.
pub(crate) fn call_devices(events: &[Value], joined: impl Fn(&str) -> bool) -> Vec<CallDevice> {
    let mut found: HashMap<(String, String), CallDevice> = HashMap::new();
    for event in events {
        if event.get("type").and_then(Value::as_str) != Some(MEMBERSHIP) {
            continue;
        }
        let (Some(sender), Some(state_key), Some(content)) = (
            event.get("sender").and_then(Value::as_str),
            event.get("state_key").and_then(Value::as_str),
            event.get("content"),
        ) else {
            continue;
        };
        if !joined(sender) {
            continue;
        }
        let Some(session) = session_of(content) else {
            continue;
        };
        let Some(received) = event.get("origin_server_ts").and_then(Value::as_u64) else {
            continue;
        };
        let membership = MembershipData::Session(&session);
        // Reckoned in milliseconds: a system's own clock type holds only so
        // much, and how much differs between systems.
        let joined_ts = membership
            .created_ts()
            .map_or(received, |ts| u64::from(ts.0));
        let lasts = u64::try_from(session.expires.as_millis()).unwrap_or(u64::MAX);
        let expires_ts = joined_ts.saturating_add(lasts);
        if joined_ts > received.saturating_add(CLOCKS_DIFFER_MS)
            || expires_ts > received.saturating_add(MOST_AHEAD_MS)
            || crate::util::now_ms() > expires_ts
        {
            continue;
        }
        let Application::Call(call) = membership.application() else {
            continue;
        };
        if !membership.is_room_call() || !call.call_id.is_empty() {
            continue;
        }
        // The foci as their sender wrote them: a typed copy would drop a
        // field that is there with no value.
        let foci: Vec<Value> = content
            .get("foci_preferred")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if foci
            .iter()
            .any(|focus| is_livekit_kind(focus) && !livekit_usable(focus))
        {
            continue;
        }
        let device_id = membership.device_id().to_string();
        if !key_agrees(state_key, sender, &device_id, &membership) {
            continue;
        }
        let transports = foci
            .iter()
            .filter_map(|focus| livekit_transport(focus, sender))
            .collect();
        let member_id = content_member_id(event).unwrap_or_else(|| format!("{sender}:{device_id}"));
        let device = CallDevice {
            user_id: sender.to_owned(),
            device_id: device_id.clone(),
            state_key: state_key.to_owned(),
            event_id: event
                .get("event_id")
                .and_then(Value::as_str)
                .map(str::to_owned),
            member_id,
            received_ts: received,
            joined_ts,
            intent: membership
                .call_intent()
                .map(|intent| intent.as_str().to_owned()),
            expires_ts,
            transports,
        };
        // The newer of two memberships of one device, as the homeserver
        // received them; of two received at once, the one under the
        // smaller key, whatever order they were read in.
        let entry = (sender.to_owned(), device_id);
        match found.get(&entry) {
            Some(kept)
                if (kept.received_ts, std::cmp::Reverse(&kept.state_key))
                    >= (device.received_ts, std::cmp::Reverse(&device.state_key)) => {}
            _ => {
                found.insert(entry, device);
            }
        }
    }
    let mut devices: Vec<CallDevice> = found.into_values().collect();
    devices.sort_by(|a, b| {
        (a.joined_ts, &a.user_id, &a.device_id).cmp(&(b.joined_ts, &b.user_id, &b.device_id))
    });
    devices
}

/// The session membership a content gives, read as Element Call reads one:
/// from its top-level fields, whatever else it holds, and lasting four hours
/// when it does not say. A content without them (the legacy form, which lists
/// a user's devices in `memberships`, or the empty one) gives none.
fn session_of(content: &Value) -> Option<SessionMembershipData> {
    let mut fields = content.as_object()?.clone();
    if !fields.contains_key("device_id") {
        return None;
    }
    fields
        .entry("expires")
        .or_insert(Value::from(DEFAULT_EXPIRES_MS));
    serde_json::from_value(Value::Object(fields)).ok()
}

/// The `membershipID` a session membership names itself by, if it is text.
fn content_member_id(event: &Value) -> Option<String> {
    event
        .pointer("/content/membershipID")
        .and_then(Value::as_str)
        .map(str::to_owned)
}

/// Whether a state key names the membership's sender and device: the bare
/// user ID for the legacy form (all of a user's devices in one event), and
/// `[_]{user}_{device}[_m.call]` for a session.
fn key_agrees(
    state_key: &str,
    sender: &str,
    device_id: &str,
    membership: &MembershipData<'_>,
) -> bool {
    match membership {
        MembershipData::Legacy(_) => state_key == sender,
        MembershipData::Session(_) => {
            let key = state_key.strip_prefix('_').unwrap_or(state_key);
            let Some(rest) = key
                .strip_prefix(sender)
                .and_then(|rest| rest.strip_prefix('_'))
            else {
                return false;
            };
            rest == device_id || rest.strip_suffix("_m.call") == Some(device_id)
        }
        _ => false,
    }
}

/// Whether a focus or transport names itself LiveKit's.
pub(crate) fn is_livekit_kind(focus: &Value) -> bool {
    matches!(
        focus.get("type").and_then(Value::as_str),
        Some("livekit" | "m.livekit")
    )
}

/// Whether each address a LiveKit focus or transport names, its JWT service
/// (`livekit_service_url`) and its SFU (`url`), is a plain web address: of
/// the kind's schemes, with a host, and with no query, fragment or user
/// info. Element Call appends its endpoints to the address as text, so they
/// would land in the query or the fragment, outside the path that Element
/// Call's frame recognizes a token request by. One it does not name is no
/// matter.
pub(crate) fn addresses_usable(focus: &Value) -> bool {
    let plain = |key: &str, schemes: &[&str]| {
        focus.get(key).is_none_or(|value| {
            value
                .as_str()
                .and_then(|text| url::Url::parse(text).ok())
                .is_some_and(|url| {
                    schemes.contains(&url.scheme())
                        && url.host().is_some()
                        && url.query().is_none()
                        && url.fragment().is_none()
                        && url.username().is_empty()
                        && url.password().is_none()
                })
        })
    };
    plain("livekit_service_url", &["https", "http"])
        && plain("url", &["https", "http", "wss", "ws"])
}

/// Whether a LiveKit focus or transport is one Element Call can use: it
/// names a JWT service, an SFU address (MSC4195) or both, and each it names
/// is a plain web address ([`addresses_usable`]). The same rule for the
/// account's own transports and for the foci other devices advertise.
pub(crate) fn livekit_usable(focus: &Value) -> bool {
    (focus.get("livekit_service_url").is_some() || focus.get("url").is_some())
        && addresses_usable(focus)
}

/// A LiveKit focus as (SFU address, server name): the server name the focus
/// names, or else its advertiser's. The SFU address (`url`, MSC4195) is what
/// a token request through the homeserver names; a focus with only a JWT
/// service (`livekit_service_url`) has none, and Element Call asks that
/// service itself.
pub(crate) fn livekit_transport(focus: &Value, advertiser: &str) -> Option<(String, String)> {
    if !is_livekit_kind(focus) {
        return None;
    }
    let url = focus.get("url").and_then(Value::as_str)?;
    let server = focus
        .get("server_name")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or_else(|| {
            UserId::parse(advertiser)
                .ok()
                .map(|user| user.server_name().to_string())
        })?;
    Some((url.to_owned(), server))
}

/// A room's call memberships as stored, with the member events of their
/// senders that are joined to the room: what [`call_devices`] decides on,
/// read at once.
pub(crate) struct CallState {
    /// The call membership events, as the homeserver sent them.
    pub events: Vec<Value>,
    /// The senders of those that are joined to the room.
    pub joined: BTreeSet<String>,
    /// The member event of each joined sender, as the homeserver sent it.
    pub members: HashMap<String, Value>,
    /// The senders the stored members do not have, though nothing says that
    /// they are not in the room.
    pub unknown: BTreeSet<String>,
}

impl CallState {
    /// The devices in the call.
    pub(crate) fn devices(&self) -> Vec<CallDevice> {
        call_devices(&self.events, |user| self.joined.contains(user))
    }

    /// The users in the call, or who may be, whom the stored members do not
    /// have.
    pub(crate) fn lacking(&self) -> BTreeSet<String> {
        call_devices(&self.events, |user| self.unknown.contains(user))
            .into_iter()
            .map(|device| device.user_id)
            .collect()
    }

    /// The event that holds each state key now ([`current_ids`]).
    pub(crate) fn current(&self) -> HashMap<String, String> {
        current_ids(&self.events)
    }
}

/// Of the senders of `events`, the member event of each joined to the room
/// as stored, or as the timeline told since (`told`), if that counts, and
/// those the stored members do not have ([`CallState::unknown`]). `Err` when
/// the store cannot be read.
async fn joined(
    room: &Room,
    told: Option<&MembersTold>,
    events: &[Value],
) -> Result<(HashMap<String, Value>, BTreeSet<String>), String> {
    let senders: BTreeSet<String> = events
        .iter()
        .filter_map(|event| event.get("sender").and_then(Value::as_str))
        .map(str::to_owned)
        .collect();
    let mut joined = HashMap::new();
    let mut unknown = BTreeSet::new();
    for sender in senders {
        let found = room
            .get_state_event(StateEventType::RoomMember, &sender)
            .await
            .map_err(|error| format!("the room's members could not be read: {error}"))?;
        let stored = match found {
            Some(RawAnySyncOrStrippedState::Sync(raw)) => raw_value(&raw),
            _ => None,
        };
        let is_joined = |member: &Value| {
            let membership = member.pointer("/content/membership");
            membership.and_then(Value::as_str) == Some("join")
        };
        let known = stored.as_ref().is_some_and(is_joined);
        let member = match told {
            Some(told) => {
                let stored = stored.into_iter().collect();
                let now = told.events(room.room_id(), stored, Some(&sender));
                now.into_iter().next()
            }
            None => stored,
        };
        let Some(member) = member else {
            unknown.insert(sender);
            continue;
        };
        if is_joined(&member) {
            if !known {
                unknown.insert(sender.clone());
            }
            joined.insert(sender, member);
        }
    }
    Ok((joined, unknown))
}

/// The room's call memberships as stored; `Err` when the store cannot be
/// read, which is never taken for a call without them.
pub(crate) async fn call_state(room: &Room, told: &MembersTold) -> Result<CallState, String> {
    read_call(room, Some(told)).await
}

async fn read_call(room: &Room, told: Option<&MembersTold>) -> Result<CallState, String> {
    let events: Vec<Value> = room
        .get_state_events(StateEventType::from(MEMBERSHIP))
        .await
        .map_err(|error| format!("the room's call memberships could not be read: {error}"))?
        .iter()
        .filter_map(|event| match event {
            RawAnySyncOrStrippedState::Sync(raw) => serde_json::from_str(raw.json().get()).ok(),
            RawAnySyncOrStrippedState::Stripped(_) => None,
        })
        .collect();
    let (members, unknown) = joined(room, told, &events).await?;
    Ok(CallState {
        events,
        joined: members.keys().cloned().collect(),
        members,
        unknown,
    })
}

/// The devices in a room's call, as the stored state has them; `Err` when
/// the store cannot be read.
pub(crate) async fn devices_in(room: &Room, told: &MembersTold) -> Result<Vec<CallDevice>, String> {
    Ok(call_state(room, told).await?.devices())
}

/// The devices in a room's call by the stored members alone: those a key may
/// go to while nobody's leave may be missing from them
/// (`Room::members_known_since`).
pub(crate) async fn devices_listed(room: &Room) -> Result<Vec<CallDevice>, String> {
    Ok(read_call(room, None).await?.devices())
}

/// The event that holds each state key of the room's call memberships now,
/// by its event ID.
pub(crate) fn current_ids(stored: &[Value]) -> HashMap<String, String> {
    stored
        .iter()
        .filter_map(|event| {
            Some((
                event.get("state_key")?.as_str()?.to_owned(),
                event.get("event_id")?.as_str()?.to_owned(),
            ))
        })
        .collect()
}

/// A call membership event as the call's widget is given it, decided on the
/// room's state as stored (`current`, the event holding each key now, and
/// `devices`, the devices in the call it gives): none when it is not the
/// event that holds its key now, an earlier or overtaken one such as a read
/// of history returns; else the event as it is when it is the membership of
/// a device in the call, and with empty content, which is a leave to the
/// widget, when it is not. Its previous content is never given: whose it was
/// and whether it counted then is not known here. Any other event is given
/// as it is.
pub(crate) fn projected(
    mut event: Value,
    current: &HashMap<String, String>,
    devices: &[CallDevice],
) -> Option<Value> {
    if event.get("type").and_then(Value::as_str) != Some(MEMBERSHIP) {
        return Some(event);
    }
    let key = event.get("state_key").and_then(Value::as_str)?.to_owned();
    let id = event.get("event_id").and_then(Value::as_str)?.to_owned();
    if current.get(&key) != Some(&id) {
        return None;
    }
    let counts = devices
        .iter()
        .any(|device| device.state_key == key && device.event_id.as_deref() == Some(id.as_str()));
    let object = event.as_object_mut()?;
    if !counts {
        object.insert("content".to_owned(), Value::Object(serde_json::Map::new()));
    }
    if let Some(unsigned) = object.get_mut("unsigned").and_then(Value::as_object_mut) {
        unsigned.remove("prev_content");
    }
    Some(event)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const ALICE: &str = "@alice:example.org";
    const BOB: &str = "@bob:example.org";

    fn now() -> u64 {
        crate::util::now_ms()
    }

    /// Also on Windows, whose clock type holds less than the others'
    /// (`backend-windows.yml` runs this there).
    #[test]
    fn how_long_a_membership_lasts_is_reckoned_on_every_system() {
        let mut event = session(ALICE, &format!("_{ALICE}_PHONE_m.call"), "PHONE");
        event["content"]["expires"] = json!(9_007_199_254_740_991_u64);
        assert!(call_devices(&[event.clone()], everyone).is_empty());
        // A call that goes on: made long ago, and its time drawn out.
        let day = 24 * 3_600 * 1000;
        let made = now() - day;
        event["content"]["created_ts"] = json!(made);
        event["content"]["expires"] = json!(day + DEFAULT_EXPIRES_MS);
        let devices = call_devices(&[event.clone()], everyone);
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].joined_ts, made);
        assert_eq!(devices[0].expires_ts, made + day + DEFAULT_EXPIRES_MS);
        event["content"]["expires"] = json!(day - 1);
        assert!(call_devices(&[event], everyone).is_empty());
    }

    /// A session membership as Element Call writes it.
    fn session(sender: &str, key: &str, device: &str) -> Value {
        json!({
            "type": MEMBERSHIP,
            "sender": sender,
            "state_key": key,
            "event_id": format!("${key}"),
            "origin_server_ts": now(),
            "content": {
                "application": "m.call",
                "call_id": "",
                "scope": "m.room",
                "device_id": device,
                "membershipID": format!("{sender}:{device}"),
                "expires": 14_400_000,
                "m.call.intent": "audio",
                "focus_active": { "type": "livekit", "focus_selection": "multi_sfu" },
                "foci_preferred": [
                    {
                        "type": "livekit",
                        "livekit_service_url": "https://jwt.example.org",
                        "url": "wss://sfu.example.org"
                    }
                ],
            },
        })
    }

    fn everyone(_: &str) -> bool {
        true
    }

    #[test]
    fn a_session_membership_of_a_joined_user_is_in_the_call() {
        let devices = call_devices(
            &[session(ALICE, &format!("_{ALICE}_PHONE_m.call"), "PHONE")],
            everyone,
        );
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].user_id, ALICE);
        assert_eq!(devices[0].device_id, "PHONE");
        assert_eq!(devices[0].intent.as_deref(), Some("audio"));
        assert_eq!(
            devices[0].transports,
            // The SFU a token through the homeserver names, not the JWT
            // service of the same focus.
            [("wss://sfu.example.org".to_owned(), "example.org".to_owned())]
        );
    }

    #[test]
    fn the_widget_is_given_a_membership_only_as_the_call_has_it() {
        let key = format!("_{ALICE}_PHONE_m.call");
        let mut current = session(ALICE, &key, "PHONE");
        current["unsigned"] = json!({ "prev_content": current["content"].clone(), "age": 5 });
        let stored = [current.clone()];
        let ids = current_ids(&stored);
        let devices = call_devices(&stored, everyone);
        // The membership in the call, as it is, without what it replaced:
        // whose that was is not known here.
        let given = projected(current.clone(), &ids, &devices).unwrap();
        assert_eq!(given["content"], current["content"]);
        assert_eq!(given["unsigned"], json!({ "age": 5 }));
        // An earlier event under the same key, as a read of history gives
        // it, is not given at all, also one received at the same time as the
        // event that holds the key now.
        let mut earlier = current.clone();
        earlier["event_id"] = json!("$earlier");
        assert_eq!(projected(earlier, &ids, &devices), None);
        // A leave that holds the key now is given as it is, and the well
        // formed membership it replaced is not given with it.
        let mut leave = current.clone();
        leave["event_id"] = json!("$leave");
        leave["content"] = json!({});
        let left = [leave.clone()];
        let given = projected(
            leave.clone(),
            &current_ids(&left),
            &call_devices(&left, everyone),
        )
        .unwrap();
        assert_eq!(given["content"], json!({}));
        assert!(given.pointer("/unsigned/prev_content").is_none());
        // The current event of a device that is not in the call is a leave.
        let stranger = session(BOB, &format!("_{BOB}_DESK_m.call"), "DESK");
        let both = [current.clone(), stranger.clone()];
        let given = projected(
            stranger,
            &current_ids(&both),
            &call_devices(&both, |user| user != BOB),
        )
        .unwrap();
        assert_eq!(given["content"], json!({}));
        // Of two keys of one device, the one that does not count is a leave.
        let short = session(ALICE, &format!("_{ALICE}_PHONE"), "PHONE");
        let mut long = current.clone();
        long["origin_server_ts"] = json!(now() - 1000);
        let two = [long.clone(), short.clone()];
        let (ids, devices) = (current_ids(&two), call_devices(&two, everyone));
        assert_eq!(
            projected(long, &ids, &devices).unwrap()["content"],
            json!({})
        );
        assert_eq!(
            projected(short.clone(), &ids, &devices).unwrap()["content"],
            short["content"]
        );
        // Any other event as it is.
        let topic = json!({ "type": "m.room.topic", "state_key": "", "content": { "topic": "x" } });
        assert_eq!(projected(topic.clone(), &ids, &devices), Some(topic));
    }

    #[test]
    fn a_session_membership_is_read_as_element_call_reads_it() {
        let key = format!("_{ALICE}_PHONE_m.call");
        // Without `expires`: four hours, as Element Call gives it.
        let mut lasting = session(ALICE, &key, "PHONE");
        lasting["content"]
            .as_object_mut()
            .unwrap()
            .remove("expires");
        assert_eq!(call_devices(&[lasting.clone()], everyone).len(), 1);
        lasting["origin_server_ts"] = json!(now() - 5 * 3_600_000);
        assert_eq!(call_devices(&[lasting], everyone).len(), 0);
        // Top-level session fields beside a legacy list are the session.
        let mut both = session(ALICE, &key, "PHONE");
        both["content"]["memberships"] = json!([{ "device_id": "OTHER" }]);
        assert_eq!(call_devices(&[both], everyone)[0].device_id, "PHONE");
        // The legacy list alone is not one.
        let legacy = json!({
            "type": MEMBERSHIP, "sender": ALICE, "state_key": ALICE,
            "origin_server_ts": now(),
            "content": { "memberships": [{
                "application": "m.call", "call_id": "", "scope": "m.room",
                "device_id": "PHONE", "expires": 3_600_000,
                "foci_active": [{ "type": "livekit", "livekit_service_url": "https://jwt.example.org" }],
            }] },
        });
        assert_eq!(call_devices(&[legacy], everyone), []);
    }

    #[test]
    fn a_livekit_focus_names_an_address_its_sender_wrote() {
        let with_focus = |focus: Value| {
            let mut event = session(ALICE, &format!("_{ALICE}_PHONE_m.call"), "PHONE");
            event["content"]["foci_preferred"] = json!([focus]);
            call_devices(&[event], everyone).len()
        };
        // A LiveKit focus with no address, or with an address that is there
        // without a value, does not count, as the account's own transports.
        assert_eq!(with_focus(json!({ "type": "livekit" })), 0);
        assert_eq!(
            with_focus(json!({ "type": "livekit", "livekit_service_url": null })),
            0
        );
        assert_eq!(
            with_focus(json!({
                "type": "livekit",
                "livekit_service_url": "https://jwt.example.org",
                "url": null,
            })),
            0
        );
        assert!(!livekit_usable(&json!({ "type": "livekit" })));
        assert!(!livekit_usable(&json!({ "type": "livekit", "url": null })));
        assert_eq!(
            with_focus(json!({ "type": "livekit", "url": "wss://sfu.example.org" })),
            1
        );
        // A membership with no LiveKit focus is not this rule's.
        assert_eq!(with_focus(json!({ "type": "other" })), 1);
    }

    #[test]
    fn a_device_whose_service_address_takes_no_endpoint_is_not_in_the_call() {
        let with = |key: &str, address: &str| {
            let mut event = session(ALICE, &format!("_{ALICE}_PHONE_m.call"), "PHONE");
            event["content"]["foci_preferred"][0][key] = json!(address);
            call_devices(&[event], everyone).len()
        };
        for address in [
            "https://jwt.example.org/x?v=1",
            "https://jwt.example.org/x?",
            "https://jwt.example.org/x#part",
            "https://jwt.example.org/x#",
            "https://user:secret@jwt.example.org",
            "https://user@jwt.example.org",
            "ftp://jwt.example.org",
            "not an address",
        ] {
            assert_eq!(with("livekit_service_url", address), 0, "{address}");
        }
        assert_eq!(with("url", "wss://sfu.example.org/?room=1"), 0);
        // A plain one, with a path, counts.
        assert_eq!(
            with("livekit_service_url", "https://jwt.example.org/livekit/jwt"),
            1
        );
        assert_eq!(with("url", "wss://sfu.example.org/rtc"), 1);
        // A focus of another kind is not this rule's.
        let mut other = session(ALICE, &format!("_{ALICE}_PHONE_m.call"), "PHONE");
        other["content"]["foci_preferred"]
            .as_array_mut()
            .unwrap()
            .push(json!({ "type": "other", "url": "https://x.example.org/?q" }));
        assert_eq!(call_devices(&[other], everyone).len(), 1);
    }

    #[test]
    fn only_a_membership_that_is_what_it_says_counts() {
        let key = format!("_{ALICE}_PHONE_m.call");
        let expired = {
            let mut event = session(ALICE, &key, "PHONE");
            event["origin_server_ts"] = json!(now() - 5 * 3_600_000);
            event
        };
        let other_call = {
            let mut event = session(ALICE, &key, "PHONE");
            event["content"]["call_id"] = json!("elsewhere");
            event
        };
        let other_scope = {
            let mut event = session(ALICE, &key, "PHONE");
            event["content"]["scope"] = json!("m.user");
            event
        };
        let other_application = {
            let mut event = session(ALICE, &key, "PHONE");
            event["content"]["application"] = json!("m.game");
            event
        };
        // Bob writes a key that names Alice, and one of his own that names
        // her device in its content.
        let forged_key = session(BOB, &key, "PHONE");
        let forged_device = session(BOB, &format!("_{BOB}_LAPTOP_m.call"), "PHONE");
        let empty = json!({
            "type": MEMBERSHIP, "sender": ALICE, "state_key": key,
            "origin_server_ts": now(), "content": {},
        });
        // Times its sender gives it beyond what the homeserver says.
        let made_later = {
            let mut event = session(ALICE, &key, "PHONE");
            // Ten minutes ahead of the homeserver, and over before the
            // furthest end a membership may have.
            event["content"]["created_ts"] = json!(now() + 10 * 60_000);
            event
        };
        let lasts_long = {
            let mut event = session(ALICE, &key, "PHONE");
            event["content"]["expires"] = json!(30 * 24 * 3_600_000_u64);
            event
        };
        let no_time = {
            let mut event = session(ALICE, &key, "PHONE");
            event.as_object_mut().unwrap().remove("origin_server_ts");
            event
        };
        for event in [
            expired,
            other_call,
            other_scope,
            other_application,
            forged_key,
            forged_device,
            empty,
            made_later,
            lasts_long,
            no_time,
        ] {
            assert_eq!(
                call_devices(std::slice::from_ref(&event), everyone),
                [],
                "{event}"
            );
        }
        // A user who left the room is not in its call.
        assert_eq!(
            call_devices(&[session(ALICE, &key, "PHONE")], |user| user != ALICE),
            []
        );
    }

    #[test]
    fn every_key_form_of_a_device_names_it_once() {
        let devices = call_devices(
            &[
                session(ALICE, &format!("_{ALICE}_PHONE_m.call"), "PHONE"),
                session(ALICE, &format!("{ALICE}_PHONE_m.call"), "PHONE"),
                session(ALICE, &format!("_{ALICE}_PHONE"), "PHONE"),
                session(BOB, &format!("_{BOB}_DESK_m.call"), "DESK"),
            ],
            everyone,
        );
        let named: Vec<_> = devices
            .iter()
            .map(|d| (d.user_id.as_str(), d.device_id.as_str()))
            .collect();
        assert_eq!(named.len(), 2);
        assert!(named.contains(&(ALICE, "PHONE")) && named.contains(&(BOB, "DESK")));
    }
}
