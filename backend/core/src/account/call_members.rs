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
        MilliSecondsSinceUnixEpoch, UInt, UserId,
        events::{
            StateEventType,
            call::member::{Application, CallMemberEventContent, MembershipData},
            room::member::MembershipState,
        },
    },
};
use serde_json::Value;

use super::membership::MEMBERSHIP;

/// How much later than the homeserver received it a membership may say it
/// was made: clocks differ.
const CLOCKS_DIFFER_MS: u64 = 5 * 60 * 1000;
/// How long after the homeserver received it a membership may last: Element
/// Call's four hours, and some more for the membership it writes again
/// before they are over.
const MOST_AHEAD_MS: u64 = 8 * 3_600 * 1000;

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
        let Ok(content) = serde_json::from_value::<CallMemberEventContent>(content.clone()) else {
            continue;
        };
        let Some(received) = event.get("origin_server_ts").and_then(Value::as_u64) else {
            continue;
        };
        let origin = UInt::new(received).map(MilliSecondsSinceUnixEpoch);
        for membership in content.active_memberships(origin) {
            if !matches!(membership, MembershipData::Session(_)) {
                continue;
            }
            let made = membership.created_ts().map(|ts| u64::from(ts.0));
            let ends = membership.expires_ts(origin).map(|ts| u64::from(ts.0));
            if made.is_some_and(|made| made > received.saturating_add(CLOCKS_DIFFER_MS))
                || ends.is_none_or(|ends| ends > received.saturating_add(MOST_AHEAD_MS))
            {
                continue;
            }
            let Application::Call(call) = membership.application() else {
                continue;
            };
            if !membership.is_room_call() || !call.call_id.is_empty() {
                continue;
            }
            let foci: Vec<Value> = membership
                .foci_preferred()
                .iter()
                .filter_map(|focus| serde_json::to_value(focus).ok())
                .collect();
            if foci
                .iter()
                .any(|focus| is_livekit_kind(focus) && !addresses_usable(focus))
            {
                continue;
            }
            let device_id = membership.device_id().to_string();
            if !key_agrees(state_key, sender, &device_id, &membership) {
                continue;
            }
            let joined_ts = membership
                .created_ts()
                .or(origin)
                .map_or(0, |ts| u64::from(ts.0));
            let transports = foci
                .iter()
                .filter_map(|focus| livekit_transport(focus, sender))
                .collect();
            let member_id =
                content_member_id(event).unwrap_or_else(|| format!("{sender}:{device_id}"));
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
    }
    let mut devices: Vec<CallDevice> = found.into_values().collect();
    devices.sort_by(|a, b| {
        (a.joined_ts, &a.user_id, &a.device_id).cmp(&(b.joined_ts, &b.user_id, &b.device_id))
    });
    devices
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

/// A room's call memberships as stored, with whether each of their senders
/// is joined to the room: what [`call_devices`] decides on.
pub(crate) struct CallState {
    /// The call membership events, as the homeserver sent them.
    pub events: Vec<Value>,
    /// The senders of those that are joined to the room.
    pub joined: BTreeSet<String>,
}

impl CallState {
    /// The devices in the call.
    pub(crate) fn devices(&self) -> Vec<CallDevice> {
        call_devices(&self.events, |user| self.joined.contains(user))
    }
}

/// Of the senders of `events`, those joined to the room as stored; `Err` when
/// the store cannot be read.
pub(crate) async fn joined(room: &Room, events: &[Value]) -> Result<BTreeSet<String>, String> {
    let senders: BTreeSet<String> = events
        .iter()
        .filter_map(|event| event.get("sender").and_then(Value::as_str))
        .map(str::to_owned)
        .collect();
    let mut joined = BTreeSet::new();
    for sender in senders {
        let Ok(user) = UserId::parse(&sender) else {
            continue;
        };
        let member = room
            .get_member_no_sync(&user)
            .await
            .map_err(|error| format!("the room's members could not be read: {error}"))?;
        if member.is_some_and(|member| *member.membership() == MembershipState::Join) {
            joined.insert(sender);
        }
    }
    Ok(joined)
}

/// The room's call memberships as stored; `Err` when the store cannot be
/// read, which is never taken for a call without them.
pub(crate) async fn call_state(room: &Room) -> Result<CallState, String> {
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
    let joined = joined(room, &events).await?;
    Ok(CallState { events, joined })
}

/// The devices in a room's call, as the stored state has them; `Err` when
/// the store cannot be read.
pub(crate) async fn devices_in(room: &Room) -> Result<Vec<CallDevice>, String> {
    Ok(call_state(room).await?.devices())
}

/// A call membership event as the call's widget is given it: unchanged when
/// it is the membership of a device in the call (`devices`), and with empty
/// content, which is a leave to the widget, when it is not. Its previous
/// content is given only when that, under the same key and sender, would
/// count. Any other event is given as it is.
pub(crate) fn projected(
    mut event: Value,
    devices: &[CallDevice],
    joined: impl Fn(&str) -> bool,
) -> Value {
    if event.get("type").and_then(Value::as_str) != Some(MEMBERSHIP) {
        return event;
    }
    let key = event.get("state_key").and_then(Value::as_str);
    let id = event.get("event_id").and_then(Value::as_str);
    let counts = devices.iter().any(|device| {
        Some(device.state_key.as_str()) == key && (id.is_none() || device.event_id.as_deref() == id)
    });
    if !counts && let Some(object) = event.as_object_mut() {
        object.insert("content".to_owned(), Value::Object(serde_json::Map::new()));
    }
    if let Some(previous) = event.pointer("/unsigned/prev_content").cloned() {
        let mut before = event.clone();
        before["content"] = previous;
        if let Some(object) = before.as_object_mut() {
            object.remove("unsigned");
        }
        if call_devices(&[before], &joined).is_empty() {
            event["unsigned"]["prev_content"] = Value::Object(serde_json::Map::new());
        }
    }
    event
}

/// The room's call memberships with `delivered` in place of the stored ones
/// under the same keys, unless the stored one is newer: what the widget's
/// view of the call is decided on when the driver hands it membership events.
pub(crate) fn with_delivered(stored: &[Value], delivered: &[Value]) -> Vec<Value> {
    let ts = |event: &Value| event.get("origin_server_ts").and_then(Value::as_u64);
    let key = |event: &Value| {
        event
            .get("state_key")
            .and_then(Value::as_str)
            .map(str::to_owned)
    };
    let mut by_key: HashMap<String, Value> = stored
        .iter()
        .filter_map(|event| Some((key(event)?, event.clone())))
        .collect();
    for event in delivered {
        if event.get("type").and_then(Value::as_str) != Some(MEMBERSHIP) {
            continue;
        }
        let Some(k) = key(event) else {
            continue;
        };
        if by_key.get(&k).is_none_or(|kept| ts(kept) <= ts(event)) {
            by_key.insert(k, event.clone());
        }
    }
    by_key.into_values().collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const ALICE: &str = "@alice:example.org";
    const BOB: &str = "@bob:example.org";

    fn now() -> u64 {
        u64::from(MilliSecondsSinceUnixEpoch::now().0)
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
        let current = session(ALICE, &key, "PHONE");
        let devices = call_devices(std::slice::from_ref(&current), everyone);
        // The membership in the call, as it is.
        assert_eq!(projected(current.clone(), &devices, everyone), current);
        // An earlier event under the same key, as a read of history gives
        // it, is not the call's.
        let mut earlier = current.clone();
        earlier["event_id"] = json!("$earlier");
        assert_eq!(projected(earlier, &devices, everyone)["content"], json!({}));
        // Nor is a device's that is not in the call.
        let stranger = session(BOB, &format!("_{BOB}_DESK_m.call"), "DESK");
        assert_eq!(
            projected(stranger, &devices, everyone)["content"],
            json!({})
        );
        // Previous content is given only when it would count.
        let mut kept = current.clone();
        kept["unsigned"] = json!({ "prev_content": current["content"].clone() });
        assert_eq!(
            projected(kept, &devices, everyone)["unsigned"]["prev_content"],
            current["content"]
        );
        let mut dropped = current.clone();
        let mut other_device = current["content"].clone();
        other_device["device_id"] = json!("OTHER");
        dropped["unsigned"] = json!({ "prev_content": other_device });
        assert_eq!(
            projected(dropped, &devices, everyone)["unsigned"]["prev_content"],
            json!({})
        );
        // Any other event as it is.
        let topic = json!({ "type": "m.room.topic", "state_key": "", "content": { "topic": "x" } });
        assert_eq!(projected(topic.clone(), &devices, everyone), topic);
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
