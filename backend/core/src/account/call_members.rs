//! Who is in a room's call: one answer for everything that depends on it,
//! the devices a call's keys go to and come from, the transports a token may
//! be asked for, the participants a room shows, and who can ring.
//!
//! A device is in the call when its call membership is unexpired (as the
//! SDK's own active-call check says), is the room's call (application
//! `m.call`, scope `m.room`, the empty call ID), sits under a state key that
//! names the event's sender and, for a session membership, the device the
//! content names, and when its sender is joined to the room. The state key
//! checks matter: the auth rules let anyone who may send call memberships
//! write a key starting with `_`, so a key alone proves nothing about whose
//! membership it is. The times a membership gives itself are its sender's
//! word: one made later than the homeserver received it, or that lasts past
//! `MOST_AHEAD` from then, does not count.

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
            let device_id = membership.device_id().to_string();
            if !key_agrees(state_key, sender, &device_id, &membership) {
                continue;
            }
            let joined_ts = membership
                .created_ts()
                .or(origin)
                .map_or(0, |ts| u64::from(ts.0));
            let transports = membership
                .foci_preferred()
                .iter()
                .filter_map(|focus| serde_json::to_value(focus).ok())
                .filter_map(|focus| livekit_transport(&focus, sender))
                .collect();
            let device = CallDevice {
                user_id: sender.to_owned(),
                device_id: device_id.clone(),
                state_key: state_key.to_owned(),
                event_id: event
                    .get("event_id")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                joined_ts,
                intent: membership
                    .call_intent()
                    .map(|intent| intent.as_str().to_owned()),
                transports,
            };
            let entry = (sender.to_owned(), device_id);
            match found.get(&entry) {
                Some(kept) if kept.joined_ts >= device.joined_ts => {}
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

/// A LiveKit focus as (address, server name): the server name the focus
/// names, or else its advertiser's.
pub(crate) fn livekit_transport(focus: &Value, advertiser: &str) -> Option<(String, String)> {
    if !matches!(
        focus.get("type").and_then(Value::as_str),
        Some("livekit" | "m.livekit")
    ) {
        return None;
    }
    let url = focus
        .get("livekit_service_url")
        .or_else(|| focus.get("url"))
        .and_then(Value::as_str)?;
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

/// The devices in a room's call, as the stored state has them.
pub(crate) async fn devices_in(room: &Room) -> Vec<CallDevice> {
    let events: Vec<Value> = room
        .get_state_events(StateEventType::from(MEMBERSHIP))
        .await
        .unwrap_or_default()
        .iter()
        .filter_map(|event| match event {
            RawAnySyncOrStrippedState::Sync(raw) => serde_json::from_str(raw.json().get()).ok(),
            RawAnySyncOrStrippedState::Stripped(_) => None,
        })
        .collect();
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
        if matches!(
            room.get_member_no_sync(&user).await,
            Ok(Some(member)) if *member.membership() == MembershipState::Join
        ) {
            joined.insert(sender);
        }
    }
    call_devices(&events, |user| joined.contains(user))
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
                    { "type": "livekit", "livekit_service_url": "https://jwt.example.org" }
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
            [(
                "https://jwt.example.org".to_owned(),
                "example.org".to_owned()
            )]
        );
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
