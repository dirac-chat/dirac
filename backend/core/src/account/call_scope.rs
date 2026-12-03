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

use super::membership::MEMBERSHIP;

/// The most event and delay IDs a call remembers.
const REMEMBERED: usize = 512;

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
    /// The transports offered for the call.
    transports: Vec<String>,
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
    /// The keys of this device's own memberships.
    pub own_keys: &'a [String],
}

/// The room as the checks need it: its call participants' devices and the
/// transports they advertise.
#[derive(Default)]
pub(crate) struct Room {
    /// (user, device) of everyone with a call membership.
    pub devices: HashSet<(String, String)>,
    /// The transport addresses the memberships advertise.
    pub transports: HashSet<String>,
}

impl Room {
    /// From the room's call membership events, as stored.
    pub(crate) fn from_memberships<'a>(events: impl IntoIterator<Item = &'a Value>) -> Self {
        let mut room = Room::default();
        for event in events {
            let Some(sender) = event.get("sender").and_then(Value::as_str) else {
                continue;
            };
            let Some(content) = event
                .get("content")
                .filter(|c| c.as_object().is_some_and(|c| !c.is_empty()))
            else {
                continue;
            };
            let mut devices = Vec::new();
            if let Some(device) = content.get("device_id").and_then(Value::as_str) {
                devices.push(device);
            }
            // The legacy form: every device of the user in one event.
            for each in content
                .get("memberships")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                if let Some(device) = each.get("device_id").and_then(Value::as_str) {
                    devices.push(device);
                }
            }
            for device in devices {
                room.devices.insert((sender.to_owned(), device.to_owned()));
            }
            collect_transports(content, &mut room.transports, 0);
        }
        room
    }
}

fn collect_transports(value: &Value, into: &mut HashSet<String>, depth: usize) {
    if depth > 4 {
        return;
    }
    match value {
        Value::Object(object) => {
            for (key, value) in object {
                if matches!(key.as_str(), "url" | "livekit_service_url")
                    && let Some(url) = value.as_str()
                {
                    into.insert(url.to_owned());
                } else {
                    collect_transports(value, into, depth + 1);
                }
            }
        }
        Value::Array(values) => {
            for value in values {
                collect_transports(value, into, depth + 1);
            }
        }
        _ => {}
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
    /// Remembers the transports offered for the call.
    pub(crate) fn offered(&mut self, transports: &[Value]) {
        let mut urls = HashSet::new();
        for transport in transports {
            collect_transports(transport, &mut urls, 0);
        }
        self.transports.extend(urls);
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
        let Some(data) = data(request) else {
            return Ok(());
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
            let target = text(data, "/content/redacts").or_else(|| text(data, "/redacts"));
            return match target {
                Some(id) if self.sent.contains(id) => Ok(()),
                _ => Err("only an event the call sent can be redacted"),
            };
        }
        if data.get("delay").is_some() || data.get("parent_delay_id").is_some() {
            let own_key = text(data, "/state_key")
                .is_some_and(|key| call.own_keys.iter().any(|own| own == key));
            let empty = data
                .get("content")
                .and_then(Value::as_object)
                .is_some_and(serde_json::Map::is_empty);
            if kind != MEMBERSHIP || !own_key || !empty {
                return Err("a delayed event can only be this device's leave");
            }
        }
        Ok(())
    }

    fn check_livekit(&self, call: &Call, room: &Room, data: &Value) -> Result<(), &'static str> {
        if text(data, "/room_id") != Some(call.room_id) {
            return Err("the call is in another room");
        }
        let own = format!("{}:{}", call.user_id, call.device_id);
        if text(data, "/member_id") != Some(own.as_str()) {
            return Err("a token is only asked for this device");
        }
        match text(data, "/url") {
            Some(url)
                if self.transports.iter().any(|t| t == url) || room.transports.contains(url) =>
            {
                Ok(())
            }
            _ => Err("the transport is not one of the call's"),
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
/// one that names the call's room, from a member of it.
pub(crate) fn incoming_allowed(
    message: &Value,
    room_id: &str,
    is_member: impl Fn(&str) -> bool,
) -> bool {
    if message.get("api").and_then(Value::as_str) != Some("toWidget")
        || message.get("action").and_then(Value::as_str) != Some("send_to_device")
    {
        return true;
    }
    let names_room = text(message, "/data/content/room_id") == Some(room_id);
    names_room && text(message, "/data/sender").is_some_and(is_member)
}

/// The sender of an incoming to-device message, to check membership for.
pub(crate) fn incoming_sender(message: &Value) -> Option<&str> {
    if message.get("action").and_then(Value::as_str) == Some("send_to_device")
        && message.get("api").and_then(Value::as_str) == Some("toWidget")
    {
        text(message, "/data/sender")
    } else {
        None
    }
}

/// When the driver answered a to-device send with devices it could not
/// reach (their keys were not known yet), the request again for those
/// devices only.
pub(crate) fn retry_for_failures(answer: &Value) -> Option<Value> {
    if answer.get("action").and_then(Value::as_str) != Some("send_to_device") {
        return None;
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

    fn keys() -> Vec<String> {
        super::super::membership::own_keys(ME, DEVICE).to_vec()
    }

    fn check(scope: &Scope, room: &Room, action: &str, data: Value) -> Result<(), &'static str> {
        let keys = keys();
        let call = Call {
            room_id: ROOM,
            user_id: ME,
            device_id: DEVICE,
            own_keys: &keys,
        };
        scope.check(
            &call,
            room,
            &json!({ "api": "fromWidget", "action": action, "data": data }),
        )
    }

    fn room() -> Room {
        Room::from_memberships(&[
            json!({ "sender": "@bob:example.org", "state_key": "_@bob:example.org_BOBDEVICE_m.call",
                    "content": { "device_id": "BOBDEVICE", "foci_preferred": [
                        { "type": "livekit", "livekit_service_url": "https://jwt.bob.example" }] } }),
            json!({ "sender": "@carol:example.org", "state_key": "_@carol:example.org_GONE_m.call",
                    "content": {} }),
        ])
    }

    #[test]
    fn keys_go_only_to_the_devices_in_the_call_and_name_its_room() {
        let scope = Scope::default();
        let send = |to: Value| {
            check(
                &scope,
                &room(),
                "send_to_device",
                json!({ "type": "io.element.call.encryption_keys", "messages": to }),
            )
        };
        assert!(send(json!({ "@bob:example.org": { "BOBDEVICE": { "room_id": ROOM } } })).is_ok());
        assert!(send(json!({ "@bob:example.org": { "*": { "room_id": ROOM } } })).is_err());
        assert!(send(json!({ "@bob:example.org": { "OTHER": { "room_id": ROOM } } })).is_err());
        assert!(send(json!({ "@carol:example.org": { "GONE": { "room_id": ROOM } } })).is_err());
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
    fn incoming_keys_reach_the_widget_only_for_its_room_from_its_members() {
        let message = |room: &str, sender: &str| {
            json!({ "api": "toWidget", "action": "send_to_device",
            "data": { "type": "io.element.call.encryption_keys", "sender": sender, "content": { "room_id": room } } })
        };
        let member = |user: &str| user == "@bob:example.org";
        assert!(incoming_allowed(
            &message(ROOM, "@bob:example.org"),
            ROOM,
            member
        ));
        assert!(!incoming_allowed(
            &message("!other:example.org", "@bob:example.org"),
            ROOM,
            member
        ));
        assert!(!incoming_allowed(
            &message(ROOM, "@mallory:example.org"),
            ROOM,
            member
        ));
        assert!(incoming_allowed(
            &json!({ "api": "toWidget", "action": "update_state" }),
            ROOM,
            member
        ));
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
        let own = &keys()[0];
        assert!(delayed(MEMBERSHIP, own, json!({})).is_ok());
        assert!(delayed(MEMBERSHIP, own, json!({ "application": "m.call" })).is_err());
        assert!(delayed(MEMBERSHIP, "_@bob:example.org_BOBDEVICE_m.call", json!({})).is_err());
        assert!(delayed("io.element.call.encryption_keys", "", json!({ "keys": [] })).is_err());
    }

    #[test]
    fn only_the_calls_own_delayed_events_are_changed_or_handed_over() {
        let mut scope = Scope::default();
        scope.answered(&json!({ "action": "send_event", "response": { "delay_id": "mine" } }));
        scope.offered(&[
            json!({ "type": "livekit", "livekit_service_url": "https://jwt.example.org" }),
        ]);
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
                json!({ "room_id": ROOM, "member_id": format!("{ME}:{DEVICE}"), "url": "https://jwt.example.org", "delay_id": id }),
            )
        };
        assert!(hand("mine").is_ok());
        assert!(hand("someone_elses").is_err());
    }

    #[test]
    fn a_livekit_token_is_for_this_device_from_a_transport_of_the_call() {
        let mut scope = Scope::default();
        scope.offered(&[json!({ "type": "livekit", "url": "https://sfu.example.org" })]);
        let token = |member: &str, url: &str, room_id: &str| {
            check(
                &scope,
                &room(),
                super::super::call::LIVEKIT_GET_TOKEN,
                json!({ "room_id": room_id, "member_id": member, "url": url, "slot_id": "m.call#ROOM" }),
            )
        };
        let me = format!("{ME}:{DEVICE}");
        assert!(token(&me, "https://sfu.example.org", ROOM).is_ok());
        // A participant's own transport, for a call across homeservers.
        assert!(token(&me, "https://jwt.bob.example", ROOM).is_ok());
        assert!(token(&me, "https://elsewhere.example", ROOM).is_err());
        assert!(
            token(
                "@bob:example.org:BOBDEVICE",
                "https://sfu.example.org",
                ROOM
            )
            .is_err()
        );
        assert!(token(&me, "https://sfu.example.org", "!other:example.org").is_err());
    }

    #[test]
    fn devices_a_key_did_not_reach_are_sent_it_again() {
        let answer = json!({ "api": "fromWidget", "action": "send_to_device", "requestId": "r",
            "data": { "type": "io.element.call.encryption_keys", "encrypted": true, "messages": {
                "@bob:example.org": { "B1": { "k": 1 }, "B2": { "k": 2 } } } },
            "response": { "failures": { "@bob:example.org": ["B2"] } } });
        let retry = retry_for_failures(&answer).unwrap();
        assert_eq!(
            retry["data"]["messages"],
            json!({ "@bob:example.org": { "B2": { "k": 2 } } })
        );
        assert!(retry.get("response").is_none());
        let fine =
            json!({ "action": "send_to_device", "data": { "messages": {} }, "response": {} });
        assert!(retry_for_failures(&fine).is_none());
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
