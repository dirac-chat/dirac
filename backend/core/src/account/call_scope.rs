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

use matrix_sdk::{
    ruma::{
        api::client::delayed_events::update_delayed_event::UpdateAction,
        to_device::DeviceIdOrAllDevices,
    },
    widget::request::{self, Livekit, SendEvent, SendToDevice, WidgetAction},
};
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
    /// (SFU address, server name): the latest offer only.
    transports: Vec<(String, String)>,
    /// How many discoveries of the transports were asked.
    discoveries: u64,
    /// The widget asked to leave the call, and did not come back since.
    left: bool,
    /// How often it asked to leave.
    leaves: u64,
    /// The requests of the widget that send a key, by their IDs, since it last
    /// left: those not answered yet.
    key_sends: HashSet<String>,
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

fn text<'a>(value: &'a Value, pointer: &str) -> Option<&'a str> {
    value.pointer(pointer).and_then(Value::as_str)
}

/// A widget request, read once as the driver reads it: what every check here
/// decides on. It names the call's widget (`widget_id`), as the driver
/// requires of what it serves.
pub(crate) fn read(request: &Value, widget_id: &str) -> Result<WidgetAction, String> {
    // Every request names its fields in an object: the driver would read a
    // list as the fields in order, which no check here reads.
    if !request.get("data").is_some_and(Value::is_object) {
        return Err("the request's data is not an object".to_owned());
    }
    let decoded = request::decode(&request.to_string())?;
    if decoded.widget_id != widget_id {
        return Err("the request names another widget".to_owned());
    }
    Ok(decoded.action)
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

    /// Numbers a discovery of the transports as it is asked: only the answer
    /// to the latest one asked is taken in ([`Self::discovered`]).
    pub(crate) fn discovery_asked(&mut self) -> u64 {
        self.discoveries += 1;
        self.discoveries
    }

    /// Takes in the transports discovery `asked` found, if no later one was
    /// asked meanwhile: `false` when one was, and the offer stays as it is.
    pub(crate) fn discovered(&mut self, asked: u64, transports: &[Value], own: &str) -> bool {
        if asked != self.discoveries {
            return false;
        }
        self.offered(transports, own);
        true
    }

    /// How many transports a token may be asked from now.
    #[cfg(test)]
    pub(crate) fn offered_count(&self) -> usize {
        self.transports.len()
    }

    /// Takes in an action of the widget that goes to the driver: whether it
    /// leaves the call with it, by emptying its membership or having the leave
    /// it arranged sent, or comes into it. `id` is the request's.
    pub(crate) fn asked(&mut self, action: &WidgetAction, id: &str) {
        let leaves = match action {
            WidgetAction::SendToDevice(_) => {
                // The widget may have left since this was checked.
                if !self.left {
                    self.key_sends.insert(id.to_owned());
                }
                return;
            }
            WidgetAction::SendEvent(sent)
                if sent.event_type == MEMBERSHIP
                    && sent.state_key.is_some()
                    && sent.delay.is_none() =>
            {
                serde_json::from_str::<serde_json::Map<String, Value>>(sent.content.get())
                    .is_ok_and(|content| content.is_empty())
            }
            WidgetAction::UpdateDelayedEvent(update) if update.action == UpdateAction::Send => true,
            _ => return,
        };
        self.left = leaves;
        if leaves {
            self.leaves += 1;
            self.key_sends.clear();
        }
    }

    /// How often the widget asked to leave the call so far.
    pub(crate) fn leaves(&self) -> u64 {
        self.leaves
    }

    /// Takes in that the widget's request `id` to send a key is answered:
    /// whether that key is still of use, as the call was not left since.
    pub(crate) fn key_answered(&mut self, id: &str) -> bool {
        self.key_sends.remove(id)
    }

    /// Whether checking the action needs the room's call memberships.
    pub(crate) fn needs(action: &WidgetAction) -> Needs {
        match action {
            WidgetAction::LivekitToken(_) | WidgetAction::LivekitHandover(_) => Needs::Room,
            _ => Needs::Nothing,
        }
    }

    /// Checks an action of the widget: `Err` says why it is refused. Asked
    /// when the widget sends the request and again right before the driver
    /// runs it.
    pub(crate) fn check(
        &self,
        call: &Call,
        room: &Room,
        action: &WidgetAction,
    ) -> Result<(), &'static str> {
        let needed = match action {
            WidgetAction::GetRtcTransports => Some(RTC_TRANSPORTS),
            WidgetAction::DownloadFile { .. } => Some(DOWNLOAD_FILE),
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
        match action {
            WidgetAction::SendEvent(sent) => self.check_send(call, sent),
            WidgetAction::UpdateDelayedEvent(update) if self.delays.contains(&update.delay_id) => {
                Ok(())
            }
            WidgetAction::UpdateDelayedEvent(_) => {
                Err("only the call's own delayed events can be changed")
            }
            // One that waited to be sent again, too.
            WidgetAction::SendToDevice(_) if self.left => Err("the call was left"),
            WidgetAction::SendToDevice(sent) => check_to_device(call, sent),
            WidgetAction::LivekitToken(token) => self.check_livekit(call, room, token),
            WidgetAction::LivekitHandover(handover) => {
                self.check_livekit(call, room, handover)?;
                match &handover.delay_id {
                    Some(id) if self.delays.contains(id) => Ok(()),
                    _ => Err("only the call's own delayed leave can be handed over"),
                }
            }
            _ => Ok(()),
        }
    }

    fn check_send(&self, call: &Call, sent: &SendEvent) -> Result<(), &'static str> {
        let content: Value =
            serde_json::from_str(sent.content.get()).map_err(|_| "the content is not JSON")?;
        let delayed = sent.delay.is_some();
        if sent.event_type == "m.room.redaction" {
            // Sent at once, of the event its content names: the driver sends a
            // redaction of `content.redacts`, and a delayed one as a plain
            // event.
            if delayed {
                return Err("a redaction is never delayed");
            }
            return match content.get("redacts").and_then(Value::as_str) {
                Some(id) if self.sent.contains(id) => Ok(()),
                _ => Err("only an event the call sent can be redacted"),
            };
        }
        if sent.event_type == MEMBERSHIP
            && let Some(key) = &sent.state_key
        {
            if key != call.own_key {
                return Err("a call writes only this device's membership");
            }
            let empty = content.as_object().is_some_and(serde_json::Map::is_empty);
            if delayed && !empty {
                return Err("a delayed event can only be this device's leave");
            }
            if !writable(&content, call.user_id, call.device_id, call.own_key) {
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
    /// this device in the room's call, at an SFU the homeserver offered or a
    /// device in the call advertises. A token is asked from the server that
    /// transport belongs to; a hand-over names no server and goes to the
    /// account's own homeserver, so it is matched by the address alone.
    fn check_livekit(&self, call: &Call, room: &Room, asked: &Livekit) -> Result<(), &'static str> {
        if asked.room_id.as_str() != call.room_id {
            return Err("the call is in another room");
        }
        let own = format!("{}:{}", call.user_id, call.device_id);
        if asked.member_id != own {
            return Err("a token is only asked for this device");
        }
        if asked.slot_id != super::call_members::ROOM_CALL_SLOT {
            return Err("a token is only asked for the room's call");
        }
        let handover = asked.delay_id.is_some();
        // A request that names no server is asked from the account's own
        // homeserver, by its name.
        let own_server = matrix_sdk::ruma::UserId::parse(call.user_id)
            .map(|user| user.server_name().to_string())
            .map_err(|_| "the account has no server name")?;
        let server = asked
            .server_name
            .as_ref()
            .map_or(own_server.as_str(), |server| server.as_str());
        let matches = |(address, name): &(String, String)| {
            *address == asked.url && (handover || server == name)
        };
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

/// A key send: encrypted, in this call's room, to named devices. Who of them
/// gets it is decided as it is sent: the devices in the call then
/// (`call::in_call_now`).
fn check_to_device(call: &Call, sent: &SendToDevice) -> Result<(), &'static str> {
    if !TO_DEVICE_TYPES.contains(&sent.event_type.as_str()) {
        return Err("a call sends only its keys to devices");
    }
    // In every room, encrypted or not: a key in the clear is the
    // homeserver's to read.
    if !sent.encrypted {
        return Err("a call's keys are sent encrypted");
    }
    for devices in sent.messages.values() {
        for (device, content) in devices {
            if !matches!(device, DeviceIdOrAllDevices::DeviceId(_)) {
                return Err("keys go to the devices in the call, not to every device of someone");
            }
            let room = content.get_field::<String>("room_id").ok().flatten();
            if room.as_deref() != Some(call.room_id) {
                return Err("a key names the call's room");
            }
        }
    }
    Ok(())
}

/// What becomes of a to-device message the driver passes on.
#[derive(Debug, PartialEq)]
pub(crate) enum Incoming {
    /// It reaches the widget.
    Pass,
    /// It comes from a device that is not in the call yet: it waits for the
    /// device's membership (`call_bridge`).
    Wait,
    /// It never reaches the widget.
    Drop,
}

/// Whether a to-device message the driver passes on may reach the widget: a
/// key that names the call's room, from a device in the call as Olm
/// decryption established the device (a message that came in the clear
/// names none), and that names that device as Element Call reads it: its
/// `claimed_device_id` is the device, and its member ID (`member_id`, else
/// `member.id`, else `{user}:{device}`) is the one that device's membership
/// gives. A key from a device not in the call yet waits.
pub(crate) fn incoming(message: &Value, room_id: &str, devices: &[CallDevice]) -> Incoming {
    if !is_incoming_to_device(message) {
        return Incoming::Pass;
    }
    let (Some(sender), Some(device)) = (
        text(message, "/data/sender"),
        text(message, "/data/sender_device"),
    ) else {
        return Incoming::Drop;
    };
    if text(message, "/data/content/room_id") != Some(room_id)
        || text(message, "/data/content/member/claimed_device_id") != Some(device)
    {
        return Incoming::Drop;
    }
    // As Element Call reads it: a member ID that is there without a value
    // gives way to the next.
    let named = ["/data/content/member_id", "/data/content/member/id"]
        .iter()
        .find_map(|pointer| message.pointer(pointer).filter(|id| !id.is_null()));
    let member_id = match named {
        None => format!("{sender}:{device}"),
        Some(Value::String(id)) => id.clone(),
        Some(_) => return Incoming::Drop,
    };
    match devices
        .iter()
        .find(|known| known.user_id == sender && known.device_id == device)
    {
        Some(known) if known.member_id == member_id => Incoming::Pass,
        Some(_) => Incoming::Drop,
        None => Incoming::Wait,
    }
}

/// Whether a message of the driver is a to-device message for the widget.
pub(crate) fn is_incoming_to_device(message: &Value) -> bool {
    message.get("action").and_then(Value::as_str) == Some("send_to_device")
        && message.get("api").and_then(Value::as_str) == Some("toWidget")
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

    /// A request as the widget sends it, read and checked as the call reads
    /// and checks it.
    fn check(scope: &Scope, room: &Room, action: &str, data: Value) -> Result<(), String> {
        let key = key();
        let call = Call {
            room_id: ROOM,
            user_id: ME,
            device_id: DEVICE,
            own_key: &key,
        };
        let action = read(
            &json!({ "api": "fromWidget", "widgetId": "w", "requestId": "r",
            "action": action, "data": data }),
            "w",
        )?;
        scope.check(&call, room, &action).map_err(str::to_owned)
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
                "foci_preferred": [{ "type": "livekit", "url": transport }],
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
        // A device outside the call does not refuse the batch: who gets it is
        // decided as it is sent (`call::in_call_now`).
        assert!(send(json!({ "@bob:example.org": { "OTHER": { "room_id": ROOM } } })).is_ok());
        assert!(
            send(json!({ "@carol:example.org": { "GONE": { "room_id": ROOM },
                                                     "*": { "room_id": ROOM } } }))
            .is_err()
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

    /// A key as the driver hands it to the widget, from `sender`'s
    /// `device` as decryption established it, naming `claimed` of itself.
    fn key_from(room: &str, sender: &str, device: Option<&str>, claimed: &str) -> Value {
        let mut message = json!({ "api": "toWidget", "action": "send_to_device",
            "data": { "type": "io.element.call.encryption_keys", "sender": sender,
                      "encrypted": true,
                      "content": { "room_id": room,
                                   "member": { "claimed_device_id": claimed } } } });
        if let Some(device) = device {
            message["data"]["sender_device"] = json!(device);
        }
        message
    }

    fn devices() -> Vec<CallDevice> {
        super::super::call_members::call_devices(
            &[membership(
                "@bob:example.org",
                "BOBDEVICE",
                "https://jwt.bob.example",
            )],
            |_| true,
        )
    }

    #[test]
    fn incoming_keys_reach_the_widget_only_for_its_room_from_the_device_they_name() {
        let devices = devices();
        let bob = "@bob:example.org";
        let key = |room: &str, device: Option<&str>, claimed: &str| {
            incoming(&key_from(room, bob, device, claimed), ROOM, &devices)
        };
        assert_eq!(key(ROOM, Some("BOBDEVICE"), "BOBDEVICE"), Incoming::Pass);
        assert_eq!(
            key("!other:example.org", Some("BOBDEVICE"), "BOBDEVICE"),
            Incoming::Drop
        );
        // A key that names another device of its account than the one it
        // came from: Element Call would take it as that device's.
        assert_eq!(key(ROOM, Some("BOBDEVICE"), "BOBPHONE"), Incoming::Drop);
        // No device established by decryption.
        assert_eq!(key(ROOM, None, "BOBDEVICE"), Incoming::Drop);
        // A device not in the call yet: its key waits.
        assert_eq!(key(ROOM, Some("BOBPHONE"), "BOBPHONE"), Incoming::Wait);
        // The member ID it names is the one Bob's membership gives, read as
        // Element Call reads it.
        let mut named = key_from(ROOM, bob, Some("BOBDEVICE"), "BOBDEVICE");
        named["data"]["content"]["member"]["id"] = json!(format!("{bob}:BOBDEVICE"));
        assert_eq!(incoming(&named, ROOM, &devices), Incoming::Pass);
        named["data"]["content"]["member_id"] = json!("@bob:example.org:OTHER");
        assert_eq!(incoming(&named, ROOM, &devices), Incoming::Drop);
        named["data"]["content"]["member_id"] = json!(7);
        assert_eq!(incoming(&named, ROOM, &devices), Incoming::Drop);
        // One that is there without a value gives way to `member.id`.
        named["data"]["content"]["member_id"] = Value::Null;
        assert_eq!(incoming(&named, ROOM, &devices), Incoming::Pass);
        named["data"]["content"]["member"]["id"] = json!("@bob:example.org:OTHER");
        assert_eq!(incoming(&named, ROOM, &devices), Incoming::Drop);
        assert_eq!(
            incoming(
                &json!({ "api": "toWidget", "action": "update_state" }),
                ROOM,
                &devices
            ),
            Incoming::Pass
        );
    }

    #[test]
    fn a_request_naming_another_widget_is_refused() {
        let request = json!({ "api": "fromWidget", "widgetId": "other", "requestId": "r",
            "action": "org.matrix.msc4515.get_rtc_transports", "data": {} });
        assert!(read(&request, "w").is_err());
        assert!(read(&request, "other").is_ok());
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
            &[json!({ "type": "livekit", "url": "https://sfu.example.org" })],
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
                json!({ "room_id": ROOM, "member_id": format!("{ME}:{DEVICE}"), "url": "https://sfu.example.org", "slot_id": "m.call#ROOM", "delay_id": id }),
            )
        };
        assert!(hand("mine").is_ok());
        assert!(hand("someone_elses").is_err());
    }

    #[test]
    fn no_key_goes_out_once_the_call_was_left() {
        let action = |action: &str, data: Value| {
            read(
                &json!({ "api": "fromWidget", "widgetId": "w", "requestId": "r",
                "action": action, "data": data }),
                "w",
            )
            .unwrap()
        };
        let member = |content: Value, delay: Option<u64>| {
            let mut data = json!({ "type": MEMBERSHIP, "state_key": key(), "content": content });
            if let Some(delay) = delay {
                data["delay"] = json!(delay);
            }
            action("send_event", data)
        };
        let delayed = |what: &str| {
            action(
                "org.matrix.msc4157.update_delayed_event",
                json!({ "delay_id": "mine", "action": what }),
            )
        };
        let mut scope = Scope::default();
        let sends = |scope: &Scope| {
            check(
                scope,
                &Room::default(),
                "send_to_device",
                json!({ "type": TO_DEVICE_TYPES[0], "encrypted": true,
                "messages": { "@bob:example.org": { "BOBDEVICE": { "room_id": ROOM } } } }),
            )
            .is_ok()
        };
        let joined = || member(json!({ "application": "m.call" }), None);
        // Neither the leave that waits at the homeserver nor putting it off is
        // one.
        for stays in [member(json!({}), Some(8_000)), delayed("restart"), joined()] {
            scope.asked(&stays, "r");
            assert!(sends(&scope));
        }
        for leaves in [member(json!({}), None), delayed("send")] {
            scope.asked(&leaves, "r");
            assert!(!sends(&scope));
            scope.asked(&delayed("restart"), "r");
            assert!(!sends(&scope));
            scope.asked(&joined(), "r");
            assert!(sends(&scope), "it came back");
        }
        assert_eq!(scope.leaves(), 2);
    }

    #[test]
    fn a_key_is_of_use_until_the_call_is_left() {
        let action = |action: &str, data: Value| {
            read(
                &json!({ "api": "fromWidget", "widgetId": "w", "requestId": "r",
                "action": action, "data": data }),
                "w",
            )
            .unwrap()
        };
        let key_send = action(
            "send_to_device",
            json!({ "type": TO_DEVICE_TYPES[0], "encrypted": true, "messages": {} }),
        );
        let write = |content: Value| {
            let data = json!({ "type": MEMBERSHIP, "state_key": key(), "content": content });
            action("send_event", data)
        };
        let mut scope = Scope::default();
        scope.asked(&key_send, "before");
        scope.asked(&key_send, "answered");
        assert!(scope.key_answered("answered"));
        assert!(!scope.key_answered("answered"));
        scope.asked(&write(json!({})), "leave");
        scope.asked(&key_send, "meanwhile");
        scope.asked(&write(json!({ "application": "m.call" })), "back");
        scope.asked(&key_send, "after");
        assert!(!scope.key_answered("before"));
        assert!(!scope.key_answered("meanwhile"));
        assert!(scope.key_answered("after"));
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
            &[json!({ "type": "livekit", "url": "wss://sfu2.example.org" })],
            ME,
        );
        assert!(ask(&scope, token(&me, "https://sfu.example.org", ROOM)).is_err());
        assert!(ask(&scope, token(&me, "wss://sfu2.example.org", ROOM)).is_ok());
        // A focus with only a JWT service offers no SFU to ask a token for
        // through the homeserver; one with both offers its SFU.
        scope.offered(
            &[json!({ "type": "livekit", "livekit_service_url": "https://jwt.example.org" })],
            ME,
        );
        assert!(ask(&scope, token(&me, "https://jwt.example.org", ROOM)).is_err());
        scope.offered(
            &[
                json!({ "type": "livekit", "livekit_service_url": "https://jwt.example.org",
                      "url": "wss://sfu.example.org" }),
            ],
            ME,
        );
        assert!(ask(&scope, token(&me, "wss://sfu.example.org", ROOM)).is_ok());
        assert!(ask(&scope, token(&me, "https://jwt.example.org", ROOM)).is_err());
    }

    #[test]
    fn a_handover_is_matched_by_address_whatever_server_it_names() {
        let mut scope = Scope::default();
        scope.answered(&json!({ "action": "send_event", "response": { "delay_id": "mine" } }));
        let hand = |url: &str, server: Value| {
            check(
                &scope,
                &room(),
                super::super::call::LIVEKIT_DELEGATE_LEAVE,
                json!({ "room_id": ROOM, "member_id": format!("{ME}:{DEVICE}"), "url": url,
                        "slot_id": "m.call#ROOM", "delay_id": "mine", "server_name": server }),
            )
        };
        // Bob's SFU, which his server serves: the hand-over goes to the
        // account's own homeserver whatever the widget wrote, as the driver
        // sends it.
        assert!(hand("https://jwt.bob.example", json!("elsewhere.example")).is_ok());
        assert!(hand("https://jwt.bob.example", Value::Null).is_ok());
        assert!(hand("https://elsewhere.example", json!("example.org")).is_err());
    }

    #[test]
    fn only_the_latest_discovery_asked_is_taken_in() {
        let mut scope = Scope::default();
        let first = scope.discovery_asked();
        let second = scope.discovery_asked();
        // The later one answers first, with nothing; the earlier one then
        // answers with a service: it is not taken in.
        assert!(scope.discovered(second, &[], ME));
        assert!(!scope.discovered(
            first,
            &[json!({ "type": "livekit", "url": "wss://sfu.example.org" })],
            ME
        ));
        assert_eq!(scope.offered_count(), 0);
    }

    #[test]
    fn a_send_under_a_parent_delayed_event_is_refused_whatever_its_content() {
        let scope = Scope::default();
        let own = json!({
            "application": "m.call", "call_id": "", "scope": "m.room",
            "device_id": DEVICE, "expires": 14_400_000,
            "focus_active": { "type": "livekit", "focus_selection": "multi_sfu" },
            "foci_preferred": [],
        });
        for content in [own, json!({})] {
            let refused = check(
                &scope,
                &Room::default(),
                "send_event",
                json!({ "type": MEMBERSHIP, "state_key": key(), "content": content,
                        "parent_delay_id": "d1" }),
            )
            .unwrap_err();
            assert!(refused.contains("not supported"), "{refused}");
        }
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
                read(
                    &json!({ "api": "fromWidget", "widgetId": "w", "requestId": "r",
                              "action": action }),
                    "w"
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
