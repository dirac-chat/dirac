//! What a call's widget may ask for, beyond what its capabilities say: the
//! capabilities name event types, and a call needs less than any event of
//! those types.
//!
//! - To-device messages go only to the devices of the call's participants,
//!   never to every device of someone, and a key message names the call's
//!   room. Those that come in reach the widget only when they name its room
//!   and come from a member of it.
//! - A redaction only takes back an event the call itself sent (a lowered
//!   hand, a reaction).
//! - A call membership is written only under this device's one key, and is
//!   this device's own membership in the room's call or the empty one it
//!   leaves with (`membership::writable`).
//! - A delayed event is only the empty membership a call leaves with, under
//!   this device's own key, and only the delayed events the call scheduled
//!   are changed or handed to the homeserver.
//! - A LiveKit token is asked for this device's own membership, from a
//!   service the homeserver offered for the call or a participant in the
//!   room advertises.
//! - The requests answered by the backend instead of the driver (the RTC
//!   transports, avatars) wait, as the driver's own do, until the widget has
//!   the capability for them.

use std::collections::{HashSet, VecDeque};

use serde_json::Value;

use super::{
    call_members::CallDevice,
    membership::{MEMBERSHIP, writable},
};

/// The most event and delay IDs a call remembers.
const REMEMBERED: usize = 512;
/// The most transports of the homeserver a call remembers.
const REMEMBERED_TRANSPORTS: usize = 16;

/// The capabilities of the requests answered by the backend.
const RTC_TRANSPORTS: &str = "org.matrix.msc4515.rtc_transports";
const DOWNLOAD_FILE: &str = "org.matrix.msc4039.download_file";

/// The to-device message types a call sends and receives.
pub(crate) const TO_DEVICE_TYPES: [&str; 2] =
    ["io.element.call.encryption_keys", "m.rtc.encryption_key"];

/// What a call did that its later requests may refer to.
#[derive(Default)]
pub(crate) struct Scope {
    sent: Remembered,
    delays: Remembered,
    /// The capabilities the widget was given, once they are agreed.
    capabilities: Option<HashSet<String>>,
    /// The LiveKit transports the homeserver offered for the call, as
    /// (address, server name): the latest offer only.
    transports: Vec<(String, String)>,
}

#[derive(Default)]
struct Remembered {
    order: VecDeque<String>,
    set: HashSet<String>,
}

impl Remembered {
    fn insert(&mut self, id: &str) {
        if self.set.insert(id.to_owned()) {
            self.order.push_back(id.to_owned());
            if self.order.len() > REMEMBERED
                && let Some(oldest) = self.order.pop_front()
            {
                self.set.remove(&oldest);
            }
        }
    }

    fn contains(&self, id: &str) -> bool {
        self.set.contains(id)
    }
}

/// Who the call is for, and where.
pub(crate) struct Call<'a> {
    pub room_id: &'a str,
    pub user_id: &'a str,
    pub device_id: &'a str,
    /// The key of this device's membership in the room's call.
    pub own_key: &'a str,
}

/// The room as the checks need it: the devices in its call and the
/// transports they advertise, as [`call_members`] decides who is in it.
#[derive(Default)]
pub(crate) struct Room {
    /// (user, device) of every device in the call.
    pub devices: HashSet<(String, String)>,
    /// The LiveKit transports the devices in the call advertise, as
    /// (address, server name).
    pub transports: HashSet<(String, String)>,
}

impl Room {
    /// From the devices in the call.
    pub(crate) fn of(devices: &[CallDevice]) -> Self {
        let mut room = Room::default();
        for device in devices {
            room.devices
                .insert((device.user_id.clone(), device.device_id.clone()));
            room.transports.extend(device.transports.iter().cloned());
        }
        room
    }
}

/// What a request needs checked against the room, beyond the call's own
/// record.
pub(crate) enum Needs {
    Nothing,
    Room,
}

fn data(request: &Value) -> Option<&Value> {
    request.get("data")
}

fn text<'a>(value: &'a Value, pointer: &str) -> Option<&'a str> {
    value.pointer(pointer).and_then(Value::as_str)
}

impl Scope {
    /// Remembers the LiveKit transports the homeserver offered for the call,
    /// in place of an earlier offer. `own` is the account's user ID, whose
    /// server name a transport that names none is asked from.
    pub(crate) fn offered(&mut self, transports: &[Value], own: &str) {
        self.transports = transports
            .iter()
            .filter_map(|transport| super::call_members::livekit_transport(transport, own))
            .take(REMEMBERED_TRANSPORTS)
            .collect();
    }

    /// How many transports a token may be asked from now.
    #[cfg(test)]
    pub(crate) fn offered_count(&self) -> usize {
        self.transports.len()
    }

    /// Whether the request writes this device's call membership, at once or
    /// later.
    pub(crate) fn writes_membership(request: &Value) -> bool {
        request.get("action").and_then(Value::as_str) == Some("send_event")
            && request.pointer("/data/type").and_then(Value::as_str) == Some(MEMBERSHIP)
    }

    /// Whether checking the request needs the room's call memberships.
    pub(crate) fn needs(request: &Value) -> Needs {
        match request.get("action").and_then(Value::as_str) {
            Some(
                "send_to_device"
                | super::call::LIVEKIT_GET_TOKEN
                | super::call::LIVEKIT_DELEGATE_LEAVE,
            ) => Needs::Room,
            _ => Needs::Nothing,
        }
    }

    /// Checks a request of the widget: `Err` says why it is refused.
    pub(crate) fn check(
        &self,
        call: &Call,
        room: &Room,
        request: &Value,
    ) -> Result<(), &'static str> {
        let Some(action) = request.get("action").and_then(Value::as_str) else {
            return Ok(());
        };
        let needed = match action {
            super::call::GET_RTC_TRANSPORTS => Some(RTC_TRANSPORTS),
            super::call::DOWNLOAD_FILE => Some(DOWNLOAD_FILE),
            _ => None,
        };
        if let Some(needed) = needed
            && !self
                .capabilities
                .as_ref()
                .is_some_and(|given| given.contains(needed))
        {
            return Err("the widget does not have the capability for that");
        }
        // Every request names its fields in an object: what the driver would
        // read another way, the checks here could not see.
        let Some(data) = data(request).filter(|data| data.is_object()) else {
            return Err("the request's data is not an object");
        };
        match action {
            "send_event" => self.check_send(call, data),
            "org.matrix.msc4157.update_delayed_event" => match text(data, "/delay_id") {
                Some(id) if self.delays.contains(id) => Ok(()),
                _ => Err("only the call's own delayed events can be changed"),
            },
            "send_to_device" => check_to_device(call, room, data),
            super::call::LIVEKIT_GET_TOKEN => {
                self.check_livekit(call, room, data)?;
                Ok(())
            }
            super::call::LIVEKIT_DELEGATE_LEAVE => {
                self.check_livekit(call, room, data)?;
                match text(data, "/delay_id") {
                    Some(id) if self.delays.contains(id) => Ok(()),
                    _ => Err("only the call's own delayed leave can be handed over"),
                }
            }
            _ => Ok(()),
        }
    }

    fn check_send(&self, call: &Call, data: &Value) -> Result<(), &'static str> {
        let kind = text(data, "/type").unwrap_or_default();
        if kind == "m.room.redaction" {
            // Sent at once, of the event its content names: the driver
            // sends a redaction of `content.redacts`, and a delayed one as a
            // plain event.
            if data.get("delay").is_some() || data.get("parent_delay_id").is_some() {
                return Err("a redaction is never delayed");
            }
            let target = text(data, "/content/redacts");
            if data
                .get("redacts")
                .is_some_and(|top| top.as_str() != target)
            {
                return Err("a redaction names one event");
            }
            return match target {
                Some(id) if self.sent.contains(id) => Ok(()),
                _ => Err("only an event the call sent can be redacted"),
            };
        }
        let delayed = data.get("delay").is_some() || data.get("parent_delay_id").is_some();
        if kind == MEMBERSHIP && data.get("state_key").is_some() {
            if text(data, "/state_key") != Some(call.own_key) {
                return Err("a call writes only this device's membership");
            }
            let content = data.get("content").unwrap_or(&Value::Null);
            let empty = content.as_object().is_some_and(serde_json::Map::is_empty);
            if delayed && !empty {
                return Err("a delayed event can only be this device's leave");
            }
            if !writable(content, call.user_id, call.device_id, call.own_key) {
                return Err("a call writes only this device's own membership in the room's call");
            }
            return Ok(());
        }
        if delayed {
            return Err("a delayed event can only be this device's leave");
        }
        Ok(())
    }

    /// A LiveKit token request, or the hand-over of a delayed leave: for
    /// this device in the room's call, at a transport the homeserver offered
    /// or a device in the call advertises, from the server that transport
    /// belongs to.
    fn check_livekit(&self, call: &Call, room: &Room, data: &Value) -> Result<(), &'static str> {
        if text(data, "/room_id") != Some(call.room_id) {
            return Err("the call is in another room");
        }
        let own = format!("{}:{}", call.user_id, call.device_id);
        if text(data, "/member_id") != Some(own.as_str()) {
            return Err("a token is only asked for this device");
        }
        if text(data, "/slot_id") != Some(super::call_members::ROOM_CALL_SLOT) {
            return Err("a token is only asked for the room's call");
        }
        let Some(url) = text(data, "/url") else {
            return Err("the transport is not one of the call's");
        };
        // A request that names no server is asked from the account's own
        // homeserver, by its name.
        let own_server = matrix_sdk::ruma::UserId::parse(call.user_id)
            .map(|user| user.server_name().to_string())
            .map_err(|_| "the account has no server name")?;
        let server = match data.get("server_name") {
            None | Some(Value::Null) => own_server.as_str(),
            Some(Value::String(server)) => server.as_str(),
            Some(_) => return Err("the server name is not one"),
        };
        let matches = |(address, name): &(String, String)| address == url && server == name;
        if self.transports.iter().any(matches) || room.transports.iter().any(matches) {
            Ok(())
        } else {
            Err("the transport is not one of the call's")
        }
    }

    /// Takes in a request of the driver to the widget: the capabilities it
    /// gave the widget.
    pub(crate) fn told(&mut self, message: &Value) {
        if message.get("api").and_then(Value::as_str) != Some("toWidget")
            || message.get("action").and_then(Value::as_str) != Some("notify_capabilities")
        {
            return;
        }
        if let Some(approved) = message.pointer("/data/approved").and_then(Value::as_array) {
            self.capabilities = Some(
                approved
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect(),
            );
        }
    }

    /// Takes in the driver's answer to one of the widget's requests.
    pub(crate) fn answered(&mut self, answer: &Value) {
        if answer.get("action").and_then(Value::as_str) != Some("send_event") {
            return;
        }
        if let Some(id) = text(answer, "/response/event_id") {
            self.sent.insert(id);
        }
        if let Some(id) = text(answer, "/response/delay_id") {
            self.delays.insert(id);
        }
    }
}

fn check_to_device(call: &Call, room: &Room, data: &Value) -> Result<(), &'static str> {
    let kind = text(data, "/type").unwrap_or_default();
    if !TO_DEVICE_TYPES.contains(&kind) {
        return Err("a call sends only its keys to devices");
    }
    // In every room, encrypted or not: a key in the clear is the
    // homeserver's to read.
    if data.get("encrypted") != Some(&Value::Bool(true)) {
        return Err("a call's keys are sent encrypted");
    }
    let Some(messages) = data.get("messages").and_then(Value::as_object) else {
        return Err("no messages");
    };
    for (user, devices) in messages {
        let Some(devices) = devices.as_object() else {
            return Err("no messages");
        };
        for (device, content) in devices {
            if device == "*" {
                return Err("keys go to the devices in the call, not to every device of someone");
            }
            if !room.devices.contains(&(user.clone(), device.clone())) {
                return Err("keys go only to the devices in the call");
            }
            if text(content, "/room_id") != Some(call.room_id) {
                return Err("a key names the call's room");
            }
        }
    }
    Ok(())
}

/// Whether a to-device message the driver passes on may reach the widget:
/// one that names the call's room, from a device in the call, as Olm
/// decryption established the device (a message that came in the clear
/// names none, and never reaches it).
pub(crate) fn incoming_allowed(
    message: &Value,
    room_id: &str,
    devices: &HashSet<(String, String)>,
) -> bool {
    if !is_incoming_to_device(message) {
        return true;
    }
    let names_room = text(message, "/data/content/room_id") == Some(room_id);
    let from = text(message, "/data/sender").zip(text(message, "/data/sender_device"));
    names_room
        && from
            .is_some_and(|(user, device)| devices.contains(&(user.to_owned(), device.to_owned())))
}

/// Whether a message of the driver is a to-device message for the widget.
pub(crate) fn is_incoming_to_device(message: &Value) -> bool {
    message.get("action").and_then(Value::as_str) == Some("send_to_device")
        && message.get("api").and_then(Value::as_str) == Some("toWidget")
}

/// Narrows a to-device send tried again to the devices still in the call:
/// false when none is left.
pub(crate) fn only_to(request: &mut Value, devices: &HashSet<(String, String)>) -> bool {
    let Some(messages) = request
        .pointer_mut("/data/messages")
        .and_then(Value::as_object_mut)
    else {
        return false;
    };
    messages.retain(|user, to| {
        if let Some(to) = to.as_object_mut() {
            to.retain(|device, _| devices.contains(&(user.clone(), device.clone())));
            !to.is_empty()
        } else {
            false
        }
    });
    !messages.is_empty()
}

/// When the driver answered a to-device send with devices it could not
/// reach (their keys were not known yet), the request again for those
/// devices only; when the send failed as a whole (the homeserver could not
/// be reached), the request again.
pub(crate) fn retry_for(answer: &Value) -> Option<Value> {
    if answer.get("action").and_then(Value::as_str) != Some("send_to_device") {
        return None;
    }
    if answer.pointer("/response/error").is_some() {
        let mut request = answer.clone();
        request.as_object_mut()?.remove("response");
        return Some(request);
    }
    let failures = answer.pointer("/response/failures")?.as_object()?;
    let messages = answer.pointer("/data/messages")?.as_object()?;
    let mut retry = serde_json::Map::new();
    for (user, devices) in failures {
        let Some(sent) = messages.get(user).and_then(Value::as_object) else {
            continue;
        };
        let mut again = serde_json::Map::new();
        for device in devices
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if let Some(content) = sent.get(device) {
                again.insert(device.to_owned(), content.clone());
            }
        }
        if !again.is_empty() {
            retry.insert(user.clone(), Value::Object(again));
        }
    }
    if retry.is_empty() {
        return None;
    }
    let mut request = answer.clone();
    let object = request.as_object_mut()?;
    object.remove("response");
    object
        .get_mut("data")?
        .as_object_mut()?
        .insert("messages".to_owned(), Value::Object(retry));
    Some(request)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const ROOM: &str = "!call:example.org";
    const ME: &str = "@alice:example.org";
    const DEVICE: &str = "ALICEDEVICE";

    fn key() -> String {
        super::super::membership::own_key(ME, DEVICE, "11")
    }

    fn check(scope: &Scope, room: &Room, action: &str, data: Value) -> Result<(), &'static str> {
        let key = key();
        let call = Call {
            room_id: ROOM,
            user_id: ME,
            device_id: DEVICE,
            own_key: &key,
        };
        scope.check(
            &call,
            room,
            &json!({ "api": "fromWidget", "action": action, "data": data }),
        )
    }

    /// A device's call membership, as Element Call writes it.
    fn membership(user: &str, device: &str, transport: &str) -> Value {
        json!({
            "type": MEMBERSHIP,
            "sender": user,
            "state_key": format!("_{user}_{device}_m.call"),
            "origin_server_ts": u64::from(matrix_sdk::ruma::MilliSecondsSinceUnixEpoch::now().0),
            "content": {
                "application": "m.call", "call_id": "", "scope": "m.room",
                "device_id": device, "expires": 14_400_000,
                "focus_active": { "type": "livekit", "focus_selection": "multi_sfu" },
                "foci_preferred": [{ "type": "livekit", "livekit_service_url": transport }],
            },
        })
    }

    /// Bob is in the call; Carol left it; Dave's membership ran out.
    fn room() -> Room {
        let mut expired = membership(
            "@dave:example.org",
            "DAVEDEVICE",
            "https://jwt.dave.example",
        );
        expired["origin_server_ts"] = json!(1_000);
        Room::of(&super::super::call_members::call_devices(
            &[
                membership("@bob:example.org", "BOBDEVICE", "https://jwt.bob.example"),
                json!({ "type": MEMBERSHIP, "sender": "@carol:example.org",
                        "state_key": "_@carol:example.org_GONE_m.call", "content": {} }),
                expired,
            ],
            |_| true,
        ))
    }

    #[test]
    fn keys_go_only_to_the_devices_in_the_call_and_name_its_room() {
        let scope = Scope::default();
        let send = |to: Value| {
            check(
                &scope,
                &room(),
                "send_to_device",
                json!({ "type": "io.element.call.encryption_keys", "encrypted": true, "messages": to }),
            )
        };
        assert!(send(json!({ "@bob:example.org": { "BOBDEVICE": { "room_id": ROOM } } })).is_ok());
        // Never in the clear, whatever the room.
        for clear in [json!(false), json!(null), json!("true")] {
            assert!(
                check(
                    &scope,
                    &room(),
                    "send_to_device",
                    json!({ "type": "io.element.call.encryption_keys", "encrypted": clear,
                        "messages": { "@bob:example.org": { "BOBDEVICE": { "room_id": ROOM } } } })
                )
                .is_err()
            );
        }
        assert!(
            check(
                &scope,
                &room(),
                "send_to_device",
                json!({ "type": "io.element.call.encryption_keys",
                    "messages": { "@bob:example.org": { "BOBDEVICE": { "room_id": ROOM } } } })
            )
            .is_err()
        );
        assert!(send(json!({ "@bob:example.org": { "*": { "room_id": ROOM } } })).is_err());
        assert!(send(json!({ "@bob:example.org": { "OTHER": { "room_id": ROOM } } })).is_err());
        assert!(send(json!({ "@carol:example.org": { "GONE": { "room_id": ROOM } } })).is_err());
        assert!(
            send(json!({ "@dave:example.org": { "DAVEDEVICE": { "room_id": ROOM } } })).is_err()
        );
        assert!(
            send(
                json!({ "@bob:example.org": { "BOBDEVICE": { "room_id": "!other:example.org" } } })
            )
            .is_err()
        );
        assert!(
            check(
                &scope,
                &room(),
                "send_to_device",
                json!({ "type": "m.call.invite",
            "messages": { "@bob:example.org": { "BOBDEVICE": { "room_id": ROOM } } } })
            )
            .is_err()
        );
    }

    #[test]
    fn incoming_keys_reach_the_widget_only_for_its_room_from_a_device_in_the_call() {
        let message = |room: &str, sender: &str, device: Option<&str>| {
            let mut message = json!({ "api": "toWidget", "action": "send_to_device",
                "data": { "type": "io.element.call.encryption_keys", "sender": sender,
                          "encrypted": true, "content": { "room_id": room } } });
            if let Some(device) = device {
                message["data"]["sender_device"] = json!(device);
            }
            message
        };
        let devices = room().devices;
        let bob = "@bob:example.org";
        assert!(incoming_allowed(
            &message(ROOM, bob, Some("BOBDEVICE")),
            ROOM,
            &devices
        ));
        assert!(!incoming_allowed(
            &message("!other:example.org", bob, Some("BOBDEVICE")),
            ROOM,
            &devices
        ));
        // Another device of a member who is in the call: not in it itself.
        assert!(!incoming_allowed(
            &message(ROOM, bob, Some("BOBPHONE")),
            ROOM,
            &devices
        ));
        // No device established by decryption.
        assert!(!incoming_allowed(&message(ROOM, bob, None), ROOM, &devices));
        assert!(!incoming_allowed(
            &message(ROOM, "@dave:example.org", Some("DAVEDEVICE")),
            ROOM,
            &devices
        ));
        assert!(incoming_allowed(
            &json!({ "api": "toWidget", "action": "update_state" }),
            ROOM,
            &devices
        ));
    }

    #[test]
    fn a_key_sent_again_goes_only_to_devices_still_in_the_call() {
        let mut again = json!({ "api": "fromWidget", "action": "send_to_device",
            "data": { "type": "io.element.call.encryption_keys", "messages": {
                "@bob:example.org": { "BOBDEVICE": { "k": 1 } },
                "@carol:example.org": { "GONE": { "k": 2 } } } } });
        assert!(only_to(&mut again, &room().devices));
        assert_eq!(
            again["data"]["messages"],
            json!({ "@bob:example.org": { "BOBDEVICE": { "k": 1 } } })
        );
        // Everyone it was for has left: nothing is sent.
        let mut gone = json!({ "data": { "messages": { "@carol:example.org": { "GONE": {} } } } });
        assert!(!only_to(&mut gone, &room().devices));
    }

    #[test]
    fn only_what_the_call_sent_can_be_redacted() {
        let mut scope = Scope::default();
        scope.answered(&json!({ "action": "send_event", "response": { "event_id": "$reaction" } }));
        let redact = |scope: &Scope, id: &str| {
            check(
                scope,
                &Room::default(),
                "send_event",
                json!({ "type": "m.room.redaction", "content": { "redacts": id } }),
            )
        };
        assert!(redact(&scope, "$reaction").is_ok());
        assert!(redact(&scope, "$someone_elses").is_err());
        let send = |data: Value| check(&scope, &Room::default(), "send_event", data);
        // Delayed, it would go out as a plain event with any content.
        assert!(
            send(
                json!({ "type": "m.room.redaction", "content": { "redacts": "$reaction" },
                         "delay": 1000 })
            )
            .is_err()
        );
        assert!(
            send(
                json!({ "type": "m.room.redaction", "content": { "redacts": "$reaction" },
                         "parent_delay_id": "d" })
            )
            .is_err()
        );
        // The target outside the content is not the one the driver redacts.
        assert!(
            send(json!({ "type": "m.room.redaction", "redacts": "$reaction",
                         "content": { "redacts": "$someone_elses" } }))
            .is_err()
        );
        assert!(
            send(json!({ "type": "m.room.redaction", "redacts": "$reaction", "content": {} }))
                .is_err()
        );
    }

    #[test]
    fn a_delayed_event_is_only_this_devices_empty_leave() {
        let scope = Scope::default();
        let delayed = |kind: &str, key: &str, content: Value| {
            check(
                &scope,
                &Room::default(),
                "send_event",
                json!({ "type": kind, "state_key": key, "content": content, "delay": 8000 }),
            )
        };
        let own = &key();
        assert!(delayed(MEMBERSHIP, own, json!({})).is_ok());
        assert!(delayed(MEMBERSHIP, own, json!({ "application": "m.call" })).is_err());
        assert!(delayed(MEMBERSHIP, "_@bob:example.org_BOBDEVICE_m.call", json!({})).is_err());
        assert!(delayed("io.element.call.encryption_keys", "", json!({ "keys": [] })).is_err());
    }

    #[test]
    fn a_membership_is_written_under_this_devices_one_key_and_names_it() {
        let scope = Scope::default();
        let write = |key: &str, content: Value| {
            check(
                &scope,
                &Room::default(),
                "send_event",
                json!({ "type": MEMBERSHIP, "state_key": key, "content": content }),
            )
        };
        let own = json!({
            "application": "m.call", "call_id": "", "scope": "m.room",
            "device_id": DEVICE, "membershipID": format!("{ME}:{DEVICE}"),
            "expires": 14_400_000,
            "focus_active": { "type": "livekit", "focus_selection": "multi_sfu" },
            "foci_preferred": [],
        });
        assert!(write(&key(), own.clone()).is_ok());
        assert!(write(&key(), json!({})).is_ok());
        // No other form of the key, not the bare user ID.
        for other in [
            ME.to_owned(),
            format!("{ME}_{DEVICE}_m.call"),
            format!("_{ME}_{DEVICE}"),
            format!("{ME}_{DEVICE}"),
        ] {
            assert!(write(&other, json!({})).is_err(), "{other}");
        }
        // Only its own membership in the room's call.
        let mut other_device = own.clone();
        other_device["device_id"] = json!("OTHERDEVICE");
        let mut other_call = own.clone();
        other_call["call_id"] = json!("elsewhere");
        for content in [other_device, other_call, json!({ "memberships": [] })] {
            assert!(write(&key(), content.clone()).is_err(), "{content}");
        }
    }

    #[test]
    fn only_the_calls_own_delayed_events_are_changed_or_handed_over() {
        let mut scope = Scope::default();
        scope.answered(&json!({ "action": "send_event", "response": { "delay_id": "mine" } }));
        scope.offered(
            &[json!({ "type": "livekit", "livekit_service_url": "https://jwt.example.org" })],
            ME,
        );
        let update = |id: &str| {
            check(
                &scope,
                &Room::default(),
                "org.matrix.msc4157.update_delayed_event",
                json!({ "delay_id": id, "action": "restart" }),
            )
        };
        assert!(update("mine").is_ok());
        assert!(update("someone_elses").is_err());
        let hand = |id: &str| {
            check(
                &scope,
                &Room::default(),
                super::super::call::LIVEKIT_DELEGATE_LEAVE,
                json!({ "room_id": ROOM, "member_id": format!("{ME}:{DEVICE}"), "url": "https://jwt.example.org", "slot_id": "m.call#ROOM", "delay_id": id }),
            )
        };
        assert!(hand("mine").is_ok());
        assert!(hand("someone_elses").is_err());
    }

    #[test]
    fn a_livekit_token_is_for_this_device_from_a_transport_of_the_call() {
        let mut scope = Scope::default();
        scope.offered(
            &[json!({ "type": "livekit", "url": "https://sfu.example.org" })],
            ME,
        );
        let ask = |scope: &Scope, data: Value| {
            check(scope, &room(), super::super::call::LIVEKIT_GET_TOKEN, data)
        };
        let me = format!("{ME}:{DEVICE}");
        let token = |member: &str, url: &str, room_id: &str| json!({ "room_id": room_id, "member_id": member, "url": url, "slot_id": "m.call#ROOM" });
        assert!(ask(&scope, token(&me, "https://sfu.example.org", ROOM)).is_ok());
        // A participant's own transport, for a call across homeservers.
        assert!(ask(&scope, token(&me, "https://jwt.bob.example", ROOM)).is_ok());
        assert!(ask(&scope, token(&me, "https://elsewhere.example", ROOM)).is_err());
        // The transport of a membership that ran out.
        assert!(ask(&scope, token(&me, "https://jwt.dave.example", ROOM)).is_err());
        assert!(
            ask(
                &scope,
                token(
                    "@bob:example.org:BOBDEVICE",
                    "https://sfu.example.org",
                    ROOM
                )
            )
            .is_err()
        );
        assert!(
            ask(
                &scope,
                token(&me, "https://sfu.example.org", "!other:example.org")
            )
            .is_err()
        );
        // Another slot than the room's call.
        let mut slot = token(&me, "https://sfu.example.org", ROOM);
        slot["slot_id"] = json!("m.call#elsewhere");
        assert!(ask(&scope, slot).is_err());
        // The server a token is asked from is the transport's.
        let mut server = token(&me, "https://jwt.bob.example", ROOM);
        server["server_name"] = json!("example.org");
        assert!(ask(&scope, server.clone()).is_ok());
        server["server_name"] = json!("evil.example");
        assert!(ask(&scope, server).is_err());
        // A request that names no server is asked from the account's own: a
        // transport of another server is not its.
        scope.offered(
            &[json!({ "type": "livekit", "url": "https://sfu.remote.example", "server_name": "remote.example" })],
            ME,
        );
        let remote = token(&me, "https://sfu.remote.example", ROOM);
        assert!(ask(&scope, remote.clone()).is_err());
        let mut null = remote.clone();
        null["server_name"] = Value::Null;
        assert!(ask(&scope, null).is_err());
        let mut named = remote;
        named["server_name"] = json!("remote.example");
        assert!(ask(&scope, named).is_ok());
        // An offer of nothing leaves nothing offered.
        scope.offered(&[], ME);
        assert!(ask(&scope, token(&me, "https://sfu.example.org", ROOM)).is_err());
        // A later offer replaces the earlier one.
        scope.offered(
            &[json!({ "type": "livekit", "livekit_service_url": "https://jwt.example.org" })],
            ME,
        );
        assert!(ask(&scope, token(&me, "https://sfu.example.org", ROOM)).is_err());
        assert!(ask(&scope, token(&me, "https://jwt.example.org", ROOM)).is_ok());
    }

    #[test]
    fn devices_a_key_did_not_reach_are_sent_it_again() {
        let answer = json!({ "api": "fromWidget", "action": "send_to_device", "requestId": "r",
            "data": { "type": "io.element.call.encryption_keys", "encrypted": true, "messages": {
                "@bob:example.org": { "B1": { "k": 1 }, "B2": { "k": 2 } } } },
            "response": { "failures": { "@bob:example.org": ["B2"] } } });
        let retry = retry_for(&answer).unwrap();
        assert_eq!(
            retry["data"]["messages"],
            json!({ "@bob:example.org": { "B2": { "k": 2 } } })
        );
        assert!(retry.get("response").is_none());
        let fine =
            json!({ "action": "send_to_device", "data": { "messages": {} }, "response": {} });
        assert!(retry_for(&fine).is_none());
    }

    #[test]
    fn what_the_backend_answers_waits_for_the_capability() {
        use super::super::call::{DOWNLOAD_FILE as DOWNLOAD, GET_RTC_TRANSPORTS};
        let mut scope = Scope::default();
        let avatar = json!({ "content_uri": "mxc://example.org/a" });
        // Before the capabilities are agreed: refused.
        assert!(check(&scope, &room(), GET_RTC_TRANSPORTS, json!({})).is_err());
        assert!(check(&scope, &room(), DOWNLOAD, avatar.clone()).is_err());
        // A widget given the transports but not downloads.
        scope.told(&json!({
            "api": "toWidget",
            "action": "notify_capabilities",
            "data": { "requested": [RTC_TRANSPORTS, DOWNLOAD_FILE], "approved": [RTC_TRANSPORTS] },
        }));
        assert!(check(&scope, &room(), GET_RTC_TRANSPORTS, json!({})).is_ok());
        assert!(check(&scope, &room(), DOWNLOAD, avatar.clone()).is_err());
        // The widget saying the same is not the driver giving it.
        scope.told(&json!({
            "api": "fromWidget",
            "action": "notify_capabilities",
            "data": { "approved": [DOWNLOAD_FILE] },
        }));
        assert!(check(&scope, &room(), DOWNLOAD, avatar).is_err());
    }

    #[test]
    fn a_request_whose_data_is_not_an_object_is_refused_whatever_it_asks() {
        let scope = Scope::default();
        for action in [
            "send_event",
            "send_to_device",
            "org.matrix.msc4157.update_delayed_event",
            super::super::call::LIVEKIT_GET_TOKEN,
            super::super::call::LIVEKIT_DELEGATE_LEAVE,
            "read_events",
            "get_openid",
            "supported_api_versions",
            "content_loaded",
        ] {
            for data in [
                json!([MEMBERSHIP, key(), {}]),
                json!("text"),
                json!(null),
                json!(1),
            ] {
                assert!(
                    check(&scope, &Room::default(), action, data.clone()).is_err(),
                    "{action} {data}"
                );
            }
            assert!(
                scope
                    .check(
                        &Call {
                            room_id: ROOM,
                            user_id: ME,
                            device_id: DEVICE,
                            own_key: &key(),
                        },
                        &Room::default(),
                        &json!({ "api": "fromWidget", "action": action }),
                    )
                    .is_err(),
                "{action} without data"
            );
        }
    }

    #[test]
    fn what_a_call_remembers_is_bounded() {
        let mut remembered = Remembered::default();
        for i in 0..(REMEMBERED + 10) {
            remembered.insert(&i.to_string());
        }
        assert!(!remembered.contains("0"));
        assert!(remembered.contains(&(REMEMBERED + 9).to_string()));
        assert_eq!(remembered.set.len(), REMEMBERED);
    }
}
