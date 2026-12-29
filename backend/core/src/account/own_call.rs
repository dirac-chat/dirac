//! An experiment (feature `own-calls`, never in a release): this device in a
//! room's call without Element Call. It does the Matrix side of a call and
//! hands the media side, which lives in the host's native code, what that
//! needs: where to connect with which token, and the keys.
//!
//! It takes the widget's place on the SDK's widget driver, as the `call`
//! stream runs it: every request goes the way a widget's does
//! (`Active::call_from_widget`), so what a call may write, who is in it
//! (`call_members`), which devices a key goes to and which keys come in
//! (`call_scope`, `call_bridge`), and the leave of a call that went away
//! (`membership`) are decided by the same code, and only there.
//!
//! No key and no token is ever logged; what is logged of a failure is the
//! step it happened in and the homeserver's own error.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    sync::{Arc, Mutex},
    time::Duration,
};

use base64::{
    Engine as _,
    engine::{DecodePaddingMode, GeneralPurposeConfig, general_purpose},
};
use dirac_protocol::{
    Down, ErrorCode,
    calls::{CallParams, CallUpdate, FromWidgetParams, RingRef},
};
use matrix_sdk::{
    EncryptionState, RoomMemberships,
    config::RequestConfig,
    executor::{JoinHandle, spawn},
    ruma::{
        CanonicalJsonValue, OwnedRoomId, TransactionId, api::client::state::get_state_events,
        time::Instant,
    },
    sleep::sleep,
    timeout::timeout,
};
use serde_json::{Value, json};
use sha2::Digest as _;
use tokio::sync::{mpsc, oneshot, watch};
use zeroize::Zeroizing;

use super::{
    Active,
    call_members::{CallDevice, ROOM_CALL_SLOT, call_devices, is_livekit_kind, livekit_usable},
    call_servers::{Act, Servers},
    call_services::{self, Admission, Asking, Home, Named, Newer, Place},
    membership::MEMBERSHIP,
    own_call_hands::{self as hands, Hands},
    own_call_ring::{DECLINE, RINGS_MS, Ringing, Rung},
};
use crate::{
    conn::{Connection, Emitter},
    util::{now_ms, random_id},
};

const WIDGET_ID: &str = "dirac-own-call";
/// The driver only takes the address apart; nothing opens it.
const WIDGET_URL: &str = "https://own-call.invalid/";
const KEYS: &str = "io.element.call.encryption_keys";
const NOTIFICATION: &str = "org.matrix.msc4075.rtc.notification";

/// How long the driver's answer to a request is waited for: a little longer
/// than the driver itself takes at most.
const ANSWER_WAIT: Duration = Duration::from_secs(12);
/// How long a call's start may take until the driver is there.
const START_WAIT: Duration = Duration::from_secs(20);
/// The delays of the leave the homeserver sends when it hears nothing more
/// from this device, the one tried first first. The others are to see a
/// device that is gone leave within 30 s, and a connection lost for 20 s is
/// not to end the call.
const LEAVE_AFTER_MS: [u64; 2] = [26_000, 8_000];
/// How often that leave is put off, whatever became of the last attempt.
const PUT_OFF_EVERY: Duration = Duration::from_secs(4);
/// How long to wait before a failed write of the membership goes again.
const WRITE_AGAIN: Duration = Duration::from_secs(1);
/// How long to wait before a ring that did not go out is sent again.
const RING_AGAIN: Duration = Duration::from_secs(2);
/// How long the homeserver may take to say who is in the call.
const STATE_WAIT: Duration = Duration::from_secs(10);
/// How long a membership lasts, and how long before its end it is extended.
const LASTS_MS: u64 = 4 * 3_600_000;
const EXTEND_BEFORE_MS: u64 = 3_600_000;
/// A key younger than this is shared with who comes; an older one is
/// replaced.
const KEY_FRESH_MS: u64 = 10_000;
/// How long the devices have to get a new key before it is used.
const KEY_ARRIVES: Duration = Duration::from_secs(1);
/// The bytes a key may have, ours having the most.
const KEY_BYTES: std::ops::RangeInclusive<usize> = 16..=32;

/// Base64 with or without its padding.
const ANY_BASE64: general_purpose::GeneralPurpose = general_purpose::GeneralPurpose::new(
    &base64::alphabet::STANDARD,
    GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

/// How many of the room's last reactions are looked through for hands that
/// were raised before this device came.
const PAST_REACTIONS: u32 = 50;

type Secret = Zeroizing<Vec<u8>>;

/// How a call begins.
#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Begin {
    /// With the camera on: the others are told that it is a video call.
    pub video: bool,
    /// What the room is told of a call that nobody is in yet; none when this
    /// one is joined.
    pub ring: Option<Ring>,
    /// As in the parameters of the `call` stream.
    pub answering: Option<RingRef>,
    pub launch: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Ring {
    /// It rings, as in a direct chat.
    Ring,
    Notification,
}

/// What the media side is told, in order.
pub enum ToMedia {
    /// Connect to a media server. A call among people of several homeservers
    /// has several; this device publishes at one of them.
    Connect {
        server: u32,
        url: String,
        token: Zeroizing<String>,
        publish: bool,
        /// Media goes with a key of each device's own, and none comes without
        /// one; else neither has any, as in every client's call of a room
        /// that is not encrypted.
        encrypted: bool,
        /// Somebody else's homeserver names it: whoever connects follows no
        /// redirect and goes to public addresses only
        /// (`dirac_core::is_public_address`), checking the very one it
        /// connects to.
        elsewhere: bool,
    },
    /// That connection is not needed any more.
    Close { server: u32 },
    /// This device's key: to hold ready, before `UseOwnKey` names it.
    OwnKey { index: u8, key: Secret },
    /// Encrypt with this key from now on.
    UseOwnKey { index: u8 },
    /// A key of another device, for each name the media server may give it.
    PeerKey {
        identities: Vec<String>,
        index: u8,
        key: Secret,
    },
    /// The other devices in the call that publish at this media server, each
    /// by the names it may give them. Media of anyone else from there is not
    /// to be shown or played, whoever the server says it is.
    Peers {
        server: u32,
        identities: Vec<Vec<String>>,
    },
    /// Everybody in the call, this device among them once it is: all of them
    /// each time, whoever came first at the front, whether or not anything
    /// of them can be had.
    People(Vec<Person>),
    /// Whether the others are rung now, and nobody has come yet.
    Ringing(bool),
    /// Somebody in the call reacts, or this device did.
    Reaction {
        user_id: String,
        device_id: String,
        emoji: String,
    },
    /// A step of the call, to show and to measure; nothing in it is secret.
    Step { what: String },
    /// The call is over; `code` says what of, where it was not hung up.
    Ended {
        why: String,
        code: Option<ErrorCode>,
    },
}

/// A device in the call, for the screen.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Person {
    pub user_id: String,
    pub device_id: String,
    pub own: bool,
    /// Since when their hand is up, in milliseconds.
    pub hand: Option<u64>,
    /// The names a media server may give it.
    pub names: Vec<String>,
}

/// Hears what the media side is told. Must not block.
pub type Media = Arc<dyn Fn(ToMedia) + Send + Sync>;

enum FromMedia {
    Connected(u32),
    /// The connection to this media server is lost for good: a new token.
    Lost(u32),
    Hand(bool),
    React {
        emoji: String,
        name: String,
    },
    HangUp,
}

/// What became of a request for a token.
type Answered = (Place, Option<Admission>);

/// A call that runs. Dropped, it ends without waiting for its leave, which
/// the backend then makes in the background.
pub struct OwnCall {
    say: mpsc::UnboundedSender<FromMedia>,
    task: JoinHandle<()>,
}

impl OwnCall {
    /// The connection to this media server is up.
    pub fn connected(&self, server: u32) {
        let _ = self.say.send(FromMedia::Connected(server));
    }

    /// The connection to this media server is gone and does not come back by
    /// itself.
    pub fn lost(&self, server: u32) {
        let _ = self.say.send(FromMedia::Lost(server));
    }

    /// Raises this device's hand, or lowers it: `ToMedia::People` says when
    /// it is so.
    pub fn hand(&self, up: bool) {
        let _ = self.say.send(FromMedia::Hand(up));
    }

    /// Reacts with an emoji, by its name in words.
    pub fn react(&self, emoji: String, name: String) {
        let _ = self.say.send(FromMedia::React { emoji, name });
    }

    /// Leaves the call; `ToMedia::Ended` follows.
    pub fn hang_up(&self) {
        let _ = self.say.send(FromMedia::HangUp);
    }
}

impl Drop for OwnCall {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// What the driver says that is not the answer to a request.
enum Heard {
    Started,
    Capabilities,
    Agreed,
    State(Vec<Value>),
    Key(Value),
    OpenId(Value),
    /// An event of the room that is no state.
    Event(Value),
    Ended(Refused),
}

/// A request the driver refused or could not carry out.
#[derive(Debug)]
struct Refused {
    message: String,
    status: Option<u64>,
    code: Option<String>,
    /// The backend's own word for it.
    kind: Option<ErrorCode>,
    /// It never left this device: the room's encryption was not known yet.
    held: bool,
}

impl Refused {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            status: None,
            code: None,
            kind: None,
            held: false,
        }
    }

    /// From the `error` of a widget API answer.
    fn read(error: &Value) -> Self {
        let text = |at: &str| error.pointer(at).and_then(Value::as_str).map(str::to_owned);
        Self {
            message: text("/message").unwrap_or_else(|| "refused".to_owned()),
            status: error
                .pointer("/matrix_api_error/http_status")
                .and_then(Value::as_u64),
            code: text("/matrix_api_error/response/errcode"),
            kind: None,
            held: false,
        }
    }

    /// The homeserver does not know what was named: a delayed event it sent
    /// or dropped already.
    fn unknown(&self) -> bool {
        self.status == Some(404)
    }

    /// The homeserver answered, and will not answer otherwise.
    fn final_answer(&self) -> bool {
        self.status
            .is_some_and(|status| (400..500).contains(&status) && status != 429)
    }
}

/// The driver as a widget talks to it.
struct Driver {
    active: Arc<Active>,
    conn: Arc<Connection>,
    call_id: Mutex<String>,
    waiting: Mutex<HashMap<String, oneshot::Sender<Value>>>,
}

impl Driver {
    async fn post(&self, message: Value) -> Result<(), Refused> {
        let params = FromWidgetParams {
            call_id: self.call_id.lock().unwrap().clone(),
            message: message.to_string(),
        };
        self.active
            .call_from_widget(params, &self.conn)
            .await
            .map_err(|error| Refused::new(error.message))
    }

    /// Sends a request and waits for its answer.
    async fn ask(&self, action: &str, data: Value) -> Result<Value, Refused> {
        let id = random_id();
        let (answer, answered) = oneshot::channel();
        self.waiting.lock().unwrap().insert(id.clone(), answer);
        let sent = self
            .post(json!({
                "api": "fromWidget", "widgetId": WIDGET_ID, "requestId": id,
                "action": action, "data": data,
            }))
            .await;
        let answer = match sent {
            Ok(()) => timeout(answered, ANSWER_WAIT)
                .await
                .ok()
                .and_then(Result::ok)
                .ok_or_else(|| Refused::new("no answer")),
            Err(error) => Err(error),
        };
        self.waiting.lock().unwrap().remove(&id);
        let answer = answer?;
        match answer.get("error") {
            Some(error) => Err(Refused::read(error)),
            None => Ok(answer),
        }
    }

    /// Sends an event of the room as the request `request`, and says its ID.
    async fn send_as(
        &self,
        room_id: &str,
        event: Value,
        request: &TransactionId,
    ) -> Result<String, Refused> {
        let room = self
            .active
            .room(room_id)
            .map_err(|error| Refused::new(error.message))?;
        let kind = event
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let content = event.get("content").cloned().unwrap_or_default();
        let sending = room
            .send_raw(kind, content)
            .with_transaction_id(request)
            .with_request_config(RequestConfig::new().disable_retry().timeout(ANSWER_WAIT))
            // Tried again by whoever asks.
            .held_briefly();
        match timeout(async { sending.await }, ANSWER_WAIT).await {
            Ok(Ok(sent)) => Ok(sent.response.event_id.to_string()),
            Ok(Err(error)) => Err(Refused {
                status: error
                    .as_client_api_error()
                    .map(|error| u64::from(error.status_code.as_u16())),
                held: matches!(error, matrix_sdk::Error::EncryptionHeld(_)),
                ..Refused::new(error.to_string())
            }),
            Err(_) => Err(Refused::new("no answer")),
        }
    }

    /// Answers a request of the driver.
    async fn answer(&self, mut request: Value, response: Value) {
        request["response"] = response;
        let _ = self.post(request).await;
    }

    /// Takes in what the `call` stream carried.
    fn heard(&self, down: Down) -> Option<(Heard, Option<Value>)> {
        let update = match down {
            Down::Snap { data, .. } => serde_json::from_value::<CallUpdate>(data).ok()?,
            Down::End { error, .. } => {
                let kind = Some(error.code);
                let refused = Refused {
                    kind,
                    ..Refused::new(error.message)
                };
                return Some((Heard::Ended(refused), None));
            }
            _ => return None,
        };
        let message = match update {
            CallUpdate::Started { call_id } => {
                *self.call_id.lock().unwrap() = call_id;
                return Some((Heard::Started, None));
            }
            CallUpdate::ToWidget { message } => serde_json::from_str::<Value>(&message).ok()?,
        };
        if message.get("api").and_then(Value::as_str) == Some("fromWidget") {
            let id = message.get("requestId").and_then(Value::as_str)?;
            let waiting = self.waiting.lock().unwrap().remove(id)?;
            let _ = waiting.send(message.get("response").cloned().unwrap_or_default());
            return None;
        }
        let data = message.get("data").cloned().unwrap_or_default();
        let heard = match message.get("action").and_then(Value::as_str)? {
            "capabilities" => Heard::Capabilities,
            "notify_capabilities" => Heard::Agreed,
            "update_state" => Heard::State(data.get("state")?.as_array()?.clone()),
            "send_to_device" => Heard::Key(data),
            "openid_credentials" => Heard::OpenId(data),
            "send_event" => Heard::Event(data),
            _ => return None,
        };
        Some((heard, Some(message)))
    }
}

/// What the driver is asked to allow: what this code does, and no more.
fn capabilities(own_key: &str) -> Vec<String> {
    let mut wanted: Vec<String> = [
        "io.element.requires_client",
        "org.matrix.msc4157.send.delayed_event",
        "org.matrix.msc4157.update_delayed_event",
        "org.matrix.msc4515.rtc_transports",
        "org.matrix.msc4533.rtc_livekit_get_token",
        "org.matrix.msc2762.receive.state_event:m.room.member",
    ]
    .map(str::to_owned)
    .into();
    wanted.push(format!(
        "org.matrix.msc2762.receive.state_event:{MEMBERSHIP}"
    ));
    wanted.push(format!(
        "org.matrix.msc2762.send.state_event:{MEMBERSHIP}#{own_key}"
    ));
    wanted.push(format!("org.matrix.msc2762.send.event:{NOTIFICATION}"));
    wanted.push(format!("org.matrix.msc2762.receive.event:{DECLINE}"));
    for kind in [hands::REACTION, hands::REDACTION, hands::CALL_REACTION] {
        wanted.push(format!("org.matrix.msc2762.send.event:{kind}"));
        wanted.push(format!("org.matrix.msc2762.receive.event:{kind}"));
    }
    wanted.push(format!("org.matrix.msc3819.send.to_device:{KEYS}"));
    wanted.push(format!("org.matrix.msc3819.receive.to_device:{KEYS}"));
    wanted
}

fn intent(video: bool) -> &'static str {
    if video { "video" } else { "audio" }
}

/// Tells the room of the call this device begins with that membership
/// (MSC4075 as deployed).
fn notification(membership: &str, ring: Ring, lasts_ms: u64, video: bool, now: u64) -> Value {
    json!({ "type": NOTIFICATION, "content": {
        "slot_id": ROOM_CALL_SLOT,
        "msc4354_sticky_key": ROOM_CALL_SLOT,
        "sender_ts": now,
        "lifetime": lasts_ms,
        "notification_type": match ring {
            Ring::Ring => "ring",
            Ring::Notification => "notification",
        },
        "m.call.intent": intent(video),
        "m.mentions": { "user_ids": [], "room": true },
        "m.relates_to": { "rel_type": "m.reference", "event_id": membership },
    } })
}

/// This device's membership in the room's call (MSC4143 as deployed).
fn own_membership(
    user_id: &str,
    device_id: &str,
    room_id: &str,
    transport: &Value,
    video: bool,
    lasts_ms: u64,
    created_ts: Option<u64>,
) -> Value {
    let mut transport = transport.clone();
    transport["type"] = Value::from("livekit");
    // As Element Web's release was seen to write it.
    transport["livekit_alias"] = Value::from(room_id);
    let mut content = json!({
        "application": "m.call",
        "call_id": "",
        "scope": "m.room",
        "device_id": device_id,
        "membershipID": format!("{user_id}:{device_id}"),
        "expires": lasts_ms,
        "m.call.intent": intent(video),
        "focus_active": { "type": "livekit", "focus_selection": "multi_sfu" },
        "foci_preferred": [transport],
    });
    if let Some(created) = created_ts {
        content["created_ts"] = Value::from(created);
    }
    content
}

/// The names the media server may know a device by: `{user}:{device}` where
/// it publishes through a token service (`livekit_service_url`), and the
/// hashes of it where it names the media server (`url`).
fn identities(user_id: &str, device_id: &str, member_id: &str, content: &Value) -> Vec<String> {
    let foci = content.get("foci_preferred").and_then(Value::as_array);
    let named = |key: &str| {
        foci.into_iter()
            .flatten()
            .any(|focus| is_livekit_kind(focus) && focus.get(key).is_some())
    };
    let mut names = Vec::new();
    if named("livekit_service_url") || !named("url") {
        names.push(format!("{user_id}:{device_id}"));
    }
    if named("url") {
        names.extend(hashed_identities(user_id, device_id, member_id));
    }
    names
}

/// The hash of a device's user and member ID (MSC4195), and the one call
/// services give today, with the device ID between them. The user is in both,
/// so neither is another user's.
fn hashed_identities(user_id: &str, device_id: &str, member_id: &str) -> [String; 2] {
    let hash = |names: &[&str]| {
        let names = names.iter().map(|name| (*name).to_owned());
        let list = CanonicalJsonValue::Array(names.map(CanonicalJsonValue::String).collect());
        general_purpose::STANDARD_NO_PAD.encode(sha2::Sha256::digest(list.to_string().as_bytes()))
    };
    [
        hash(&[user_id, member_id]),
        hash(&[user_id, device_id, member_id]),
    ]
}

/// Another device in the call, as its last membership has it.
#[derive(Clone)]
struct Peer {
    joined_ts: u64,
    expires_ts: u64,
    event_id: Option<String>,
    identities: Vec<String>,
    /// Where their media is; none when it is nowhere this device may go.
    place: Option<Place>,
}

type Peers = BTreeMap<(String, String), Peer>;

/// Everybody in the call, whoever came first at the front. `own` is this
/// device, with the time and the event of its membership once it has one.
fn people(
    there: &Peers,
    own: &(String, String),
    held: Option<(u64, Option<String>)>,
    hands: &Hands,
) -> Vec<Person> {
    let person =
        |(user_id, device_id): &(String, String), event_id: Option<&str>, names, own| Person {
            user_id: user_id.clone(),
            device_id: device_id.clone(),
            own,
            hand: event_id.and_then(|event_id| hands.since(user_id, event_id)),
            names,
        };
    let mut all: Vec<_> = there
        .iter()
        .map(|(device, peer)| {
            let names = peer.identities.clone();
            let one = person(device, peer.event_id.as_deref(), names, false);
            (peer.joined_ts, device, one)
        })
        .collect();
    if let Some((joined_ts, event_id)) = held {
        let one = person(own, event_id.as_deref(), Vec::new(), true);
        all.push((joined_ts, own, one));
    }
    all.sort_by(|a, b| (a.0, a.1).cmp(&(b.0, b.1)));
    all.into_iter().map(|(_, _, one)| one).collect()
}

/// When this device joined, by its membership, and that one's event.
fn own_place(
    events: &HashMap<String, Value>,
    own: &(String, String),
) -> Option<(u64, Option<String>)> {
    let events: Vec<Value> = events.values().cloned().collect();
    call_devices(&events, |_| true)
        .into_iter()
        .find(|device| device.user_id == own.0 && device.device_id == own.1)
        .map(|device| (device.joined_ts, device.event_id))
}

/// Everyone in the call but this device, from the call memberships the
/// bridge gave (`call_members` decided who counts: the others are empty).
fn peers(events: &HashMap<String, Value>, own: &(String, String), home: &Home) -> Peers {
    let events: Vec<Value> = events.values().cloned().collect();
    let content_of = |device: &CallDevice| {
        events
            .iter()
            .find(|event| {
                event.get("state_key").and_then(Value::as_str) == Some(device.state_key.as_str())
            })
            .and_then(|event| event.get("content"))
            .cloned()
            .unwrap_or_default()
    };
    let devices = call_devices(&events, |_| true);
    // Whoever is longest in the call, this device among them.
    let oldest = devices
        .first()
        .map(|device| (device.user_id.clone(), content_of(device)));
    devices
        .into_iter()
        .filter(one_name)
        .map(|device| {
            let content = content_of(&device);
            // Everybody publishes at the first LiveKit focus they name. Older
            // clients say that they do where the oldest member does, and are
            // looked for there.
            let with_oldest = content.pointer("/focus_active/focus_selection")
                == Some(&Value::from("oldest_membership"));
            let (at, there) = match &oldest {
                Some((user_id, content)) if with_oldest => (user_id, content),
                _ => (&device.user_id, &content),
            };
            let identities =
                identities(&device.user_id, &device.device_id, &device.member_id, there);
            let place = there
                .get("foci_preferred")
                .and_then(Value::as_array)
                .and_then(|foci| foci.iter().find(|focus| is_livekit_kind(focus)))
                .and_then(|focus| home.place(focus, at));
            let peer = Peer {
                joined_ts: device.joined_ts,
                expires_ts: device.expires_ts,
                event_id: device.event_id.clone(),
                identities,
                place,
            };
            ((device.user_id, device.device_id), peer)
        })
        .filter(|(device, _)| device != own)
        .collect()
}

/// Whether a device's names are each one name to everybody who reads them: an
/// ID can hold anything, and one with a line end in it could pass for two.
fn one_name(device: &CallDevice) -> bool {
    let names = [&device.user_id, &device.device_id, &device.member_id];
    !names.iter().any(|name| name.contains(char::is_control))
}

/// Whom a key goes to.
type Recipients = Vec<(String, String)>;

/// What a change of who is in the call asks of this device's key.
#[derive(Debug, PartialEq)]
enum KeyStep {
    Keep,
    /// The key as it is, to those who came.
    Share(Recipients),
    /// A new one, to everyone in the call.
    Renew(Recipients),
}

/// This device's key, and who has it.
struct OwnKey {
    index: u8,
    key: Secret,
    made: u64,
    /// By device, when its stay in the call began.
    holders: BTreeMap<(String, String), u64>,
}

fn new_key() -> Result<Secret, Refused> {
    let mut key = Zeroizing::new(vec![0; *KEY_BYTES.end()]);
    getrandom::fill(&mut key).map_err(|_| Refused::new("no random numbers"))?;
    Ok(key)
}

impl OwnKey {
    fn first(now: u64) -> Result<Self, Refused> {
        Ok(Self {
            index: 0,
            key: new_key()?,
            made: now,
            holders: BTreeMap::new(),
        })
    }

    /// Takes in who is in the call now. Whoever left, or left and came back
    /// between two looks, had the old key: a new one is made. Someone who
    /// only came gets the key as it is while it is fresh.
    fn step(&mut self, peers: &Peers, now: u64) -> KeyStep {
        let there: BTreeMap<_, _> = peers
            .iter()
            .map(|(device, peer)| (device.clone(), peer.joined_ts))
            .collect();
        if there == self.holders {
            return KeyStep::Keep;
        }
        let gone = self
            .holders
            .iter()
            .any(|(device, since)| there.get(device) != Some(since));
        let came = there
            .keys()
            .filter(|device| !self.holders.contains_key(*device))
            .cloned()
            .collect();
        let all = there.keys().cloned().collect();
        self.holders = there;
        if gone || now.saturating_sub(self.made) >= KEY_FRESH_MS {
            KeyStep::Renew(all)
        } else {
            KeyStep::Share(came)
        }
    }

    fn renew(&mut self, now: u64) -> Result<(), Refused> {
        self.key = new_key()?;
        self.index = self.index.wrapping_add(1);
        self.made = now;
        Ok(())
    }

    /// The key message (MSC4143 as deployed), the key without padding.
    fn message(&self, room_id: &str, user_id: &str, device_id: &str) -> Value {
        let member_id = format!("{user_id}:{device_id}");
        let key = json!({
            "index": self.index,
            "key": general_purpose::STANDARD_NO_PAD.encode(&*self.key),
        });
        json!({
            "room_id": room_id,
            "member_id": member_id,
            "media_key": key,
            "keys": key,
            "member": { "id": member_id, "claimed_device_id": device_id },
        })
    }
}

/// A key another device sent, as (its user, its device, the index, the key).
/// The bridge checked who it came from.
fn peer_key(message: &Value) -> Option<(String, String, u8, Secret)> {
    let text = |at: &str| message.pointer(at).and_then(Value::as_str);
    let key = ["/content/media_key", "/content/keys"]
        .iter()
        .find_map(|at| message.pointer(at).filter(|key| key.is_object()))?;
    let index = u8::try_from(key.get("index")?.as_u64()?).ok()?;
    let bytes = Zeroizing::new(ANY_BASE64.decode(key.get("key")?.as_str()?).ok()?);
    KEY_BYTES.contains(&bytes.len()).then_some((
        text("/sender")?.to_owned(),
        text("/content/member/claimed_device_id")?.to_owned(),
        index,
        bytes,
    ))
}

/// Keeps this device's membership in the call: the leave that waits at the
/// homeserver, the membership, and writing both again when they are gone.
struct Membership {
    driver: Arc<Driver>,
    room_id: String,
    key: String,
    transport: Value,
    video: bool,
    /// The event of the membership that the room's state last showed emptied.
    /// It names the event, since the homeserver's answer to a put-off tells
    /// of the same leave, and by the time the state does the next membership
    /// may be written: that one is not gone.
    left: watch::Receiver<Option<String>>,
    /// The leave that waits, for the hang-up.
    delay: Arc<Mutex<Option<String>>>,
    /// The event of the membership as last written.
    written: Arc<Mutex<Option<String>>>,
    /// Told each time this device is in the call, with that event.
    joined: mpsc::UnboundedSender<Option<String>>,
}

impl Membership {
    async fn join(&self, content: Value) -> Result<(), Refused> {
        let answer = self.write(content, None).await?;
        *self.written.lock().unwrap() = event_id(&answer);
        Ok(())
    }

    async fn write(&self, content: Value, delay: Option<u64>) -> Result<Value, Refused> {
        let mut data = json!({ "type": MEMBERSHIP, "state_key": self.key, "content": content });
        if let Some(delay) = delay {
            data["delay"] = Value::from(delay);
        }
        self.driver.ask("send_event", data).await
    }

    /// Has the homeserver leave for this device later. False when it cannot.
    async fn arrange_leave(&self) -> Result<bool, Refused> {
        for delay in LEAVE_AFTER_MS {
            match self.write(json!({}), Some(delay)).await {
                Ok(answer) => {
                    *self.delay.lock().unwrap() = answer
                        .get("delay_id")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    return Ok(true);
                }
                Err(error) if error.final_answer() => {
                    tracing::info!(delay, code = ?error.code, "the homeserver takes no such delayed leave");
                }
                Err(error) => return Err(error),
            }
        }
        Ok(false)
    }

    /// Runs until it is aborted.
    async fn keep(mut self) {
        let (user_id, device_id) = {
            let own = &self.driver.active;
            (own.user_id.to_string(), own.device_id())
        };
        let mut delayed = true;
        // Each round is one stay in the call: it ends when the homeserver
        // left for this device, and the next one comes back.
        loop {
            if delayed && self.delay.lock().unwrap().is_none() {
                match self.arrange_leave().await {
                    Ok(can) => delayed = can,
                    Err(error) => {
                        tracing::warn!(error = %error.message, "the delayed leave was not arranged");
                        sleep(WRITE_AGAIN).await;
                        continue;
                    }
                }
            }
            let made = now_ms();
            // What has passed since is not read from the clock, which can be
            // set.
            let since = Instant::now();
            let mut lasts = LASTS_MS;
            let content = own_membership(
                &user_id,
                &device_id,
                &self.room_id,
                &self.transport,
                self.video,
                lasts,
                None,
            );
            if let Err(error) = self.join(content).await {
                tracing::warn!(error = %error.message, "the call membership was not written");
                sleep(WRITE_AGAIN).await;
                continue;
            }
            let _ = self.joined.send(self.written.lock().unwrap().clone());
            let (put_off, mut results) = mpsc::unbounded_channel::<Result<(), Refused>>();
            loop {
                tokio::select! {
                    Ok(()) = self.left.changed() => {
                        if gone(&self.left.borrow_and_update(), &self.written.lock().unwrap()) {
                            // By another hand than the leave that waits,
                            // perhaps, which must not end the next stay.
                            let delay = self.delay.lock().unwrap().take();
                            if let Some(delay_id) = delay {
                                let data = json!({ "delay_id": delay_id, "action": "cancel" });
                                let _ = self
                                    .driver
                                    .ask("org.matrix.msc4157.update_delayed_event", data)
                                    .await;
                            }
                            break;
                        }
                    }
                    Some(result) = results.recv() => if let Err(error) = result {
                        if error.unknown() {
                            // Sent already: this device is out of the call.
                            break;
                        }
                        tracing::info!(error = %error.message, "the delayed leave was not put off");
                    },
                    () = sleep(PUT_OFF_EVERY) => {
                        // Beside whatever still waits for an answer: after a
                        // lost connection that can be a while.
                        let delay = self.delay.lock().unwrap().clone();
                        if let Some(delay_id) = delay {
                            let (driver, put_off) = (self.driver.clone(), put_off.clone());
                            spawn(async move {
                                let data = json!({ "delay_id": delay_id, "action": "restart" });
                                let done = driver
                                    .ask("org.matrix.msc4157.update_delayed_event", data)
                                    .await;
                                let _ = put_off.send(done.map(|_| ()));
                            });
                        }
                        if passed_ms(since) + EXTEND_BEFORE_MS > lasts {
                            let longer = lasts + LASTS_MS;
                            let content = own_membership(
                                &user_id, &device_id, &self.room_id, &self.transport,
                                self.video, longer, Some(made),
                            );
                            match self.join(content).await {
                                Ok(()) => lasts = longer,
                                Err(error) => tracing::warn!(
                                    error = %error.message, "the call membership was not extended"
                                ),
                            }
                        }
                    }
                }
            }
            tracing::info!("the homeserver left the call for this device: back into it");
            self.delay.lock().unwrap().take();
        }
    }
}

/// What the user wants of this device's hand.
#[derive(Clone, Default, PartialEq)]
struct Wish {
    /// The membership it is to be up in.
    at: Option<String>,
    /// How often they have said so: one that was refused for good is tried
    /// again when they press again.
    presses: u32,
}

/// Has this device's hand up in the membership that is wanted, or down. Runs
/// until it is aborted.
async fn keep_hand(driver: Arc<Driver>, mut wanted: watch::Receiver<Wish>) {
    // The membership, and the event that raised it there.
    let mut up: Option<(String, String)> = None;
    loop {
        let want = wanted.borrow_and_update().at.clone();
        let done = match (&up, &want) {
            (Some((at, _)), Some(want)) if at == want => Ok(None),
            (None, None) => Ok(None),
            (Some((_, event)), _) => {
                let sent = driver.ask("send_event", hands::lower(event)).await;
                sent.map(|_| Some(None))
            }
            (None, Some(at)) => {
                let sent = driver.ask("send_event", hands::raise(at)).await;
                sent.map(|answer| event_id(&answer).map(|event| Some((at.clone(), event))))
            }
        };
        match done {
            Ok(Some(now)) => {
                up = now;
                continue;
            }
            Ok(None) => {}
            Err(error) => {
                tracing::info!(error = %error.message, "the hand was not raised or lowered");
                if !error.final_answer() {
                    sleep(WRITE_AGAIN).await;
                    continue;
                }
            }
        }
        if wanted.changed().await.is_err() {
            return;
        }
    }
}

fn passed_ms(since: Instant) -> u64 {
    u64::try_from(since.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// Whether the membership `written` last is the one that was `left`.
fn gone(left: &Option<String>, written: &Option<String>) -> bool {
    left.is_some() && left == written
}

fn event_id(event: &Value) -> Option<String> {
    let id = event.get("event_id").and_then(Value::as_str);
    id.map(str::to_owned)
}

/// Aborts a task with what holds it.
struct Aborting(JoinHandle<()>);

impl Drop for Aborting {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Gets the tokens for media servers.
struct Tokens {
    driver: Arc<Driver>,
    room_id: String,
    own: (String, String),
    /// The driver's answers to requests for an OpenID token. Held for one
    /// request at a time, so that each service is shown one of its own.
    openid: tokio::sync::Mutex<mpsc::UnboundedReceiver<Value>>,
    proxy: Option<String>,
    home: Arc<Home>,
    newer: Newer,
}

impl Tokens {
    /// A token for the media server at `place`.
    async fn token(&self, place: &Place) -> Result<Admission, Refused> {
        match place {
            Place::Own => match (&self.home.named, &self.home.service) {
                (Some(named), None) => self.by_homeserver(named).await,
                (None, Some(service)) => self.by_service(service).await,
                (Some(named), Some(service)) => match self.by_homeserver(named).await {
                    Ok(admission) => Ok(admission),
                    Err(_) => self.by_service(service).await,
                },
                (None, None) => Err(Refused::new("the media server has no address")),
            },
            Place::Service(service) => self.by_service(service).await,
            Place::Named(named) => self.by_homeserver(named).await,
        }
    }

    fn member_id(&self) -> String {
        format!("{}:{}", self.own.0, self.own.1)
    }

    /// From the account's own homeserver, for a media server that is named.
    async fn by_homeserver(&self, named: &Named) -> Result<Admission, Refused> {
        let data = json!({
            "url": named.named, "server_name": named.server_name, "room_id": self.room_id,
            "slot_id": ROOM_CALL_SLOT, "member_id": self.member_id(),
        });
        let answer = self
            .driver
            .ask("org.matrix.msc4533.rtc_livekit_get_token", data)
            .await?;
        // Never at an address the answer names instead.
        let token = answer.get("jwt").and_then(Value::as_str);
        token
            .and_then(|token| named.admission(token))
            .ok_or_else(|| Refused::new("no token in the answer"))
    }

    async fn by_service(&self, service: &call_services::Service) -> Result<Admission, Refused> {
        let openid = self.openid().await?;
        let asking = Asking {
            room_id: &self.room_id,
            user_id: &self.own.0,
            device_id: &self.own.1,
            member_id: &self.member_id(),
        };
        call_services::ask(service, &asking, &openid, self.proxy.clone(), &self.newer)
            .await
            .map_err(|error| Refused::new(error.to_string()))
    }

    /// A new OpenID token of the account, from its homeserver.
    async fn openid(&self) -> Result<Value, Refused> {
        let mut told = self.openid.lock().await;
        while told.try_recv().is_ok() {}
        self.driver.ask("get_openid", json!({})).await?;
        timeout(told.recv(), ANSWER_WAIT)
            .await
            .ok()
            .flatten()
            .filter(|told| told.get("state").and_then(Value::as_str) == Some("allowed"))
            .ok_or_else(|| Refused::new("no OpenID token"))
    }
}

/// Whom a ring in this direct chat rings: those the chat is with, and not a
/// bridge's bot beside them. None when the members could not be had.
async fn rung_in(active: &Active, room_id: &str) -> Option<BTreeSet<String>> {
    let room = active.room(room_id).ok()?;
    let joined: BTreeSet<String> = room
        .members(RoomMemberships::JOIN)
        .await
        .ok()?
        .iter()
        .map(|member| member.user_id().to_string())
        .filter(|user_id| *user_id != active.user_id.as_str())
        .collect();
    let with: BTreeSet<String> = room
        .direct_targets()
        .iter()
        .map(ToString::to_string)
        .filter(|user_id| joined.contains(user_id))
        .collect();
    Some(if with.is_empty() { joined } else { with })
}

/// The call memberships the homeserver has; none when it does not say.
async fn memberships(active: &Active, room_id: &str) -> Option<Vec<Value>> {
    let request = get_state_events::v3::Request::new(OwnedRoomId::try_from(room_id).ok()?);
    let state = timeout(async { active.client.send(request).await }, STATE_WAIT)
        .await
        .ok()?
        .ok()?;
    let state = state
        .room_state
        .iter()
        .filter_map(|event| serde_json::from_str(event.json().get()).ok())
        .collect();
    Some(of_the_joined(state))
}

/// The call memberships in a room's whole state of those who are in the room:
/// whoever left can have left one behind.
fn of_the_joined(state: Vec<Value>) -> Vec<Value> {
    let text =
        |event: &Value, at: &str| event.pointer(at).and_then(Value::as_str).map(str::to_owned);
    let joined: BTreeSet<String> = state
        .iter()
        .filter(|event| {
            text(event, "/type").as_deref() == Some("m.room.member")
                && text(event, "/content/membership").as_deref() == Some("join")
        })
        .filter_map(|event| text(event, "/state_key"))
        .collect();
    state
        .into_iter()
        .filter(|event| {
            text(event, "/type").as_deref() == Some(MEMBERSHIP)
                && text(event, "/sender").is_some_and(|sender| joined.contains(&sender))
        })
        .collect()
}

/// Takes in what the homeserver was asked for, but nothing older than what
/// the sync has told of since. This device's own membership is left to the sync.
fn take_newer(events: &mut HashMap<String, Value>, asked: Vec<Value>, own: &str) {
    let sent = |event: &Value| event.get("origin_server_ts").and_then(Value::as_u64);
    for event in asked {
        let Some(at) = event.get("state_key").and_then(Value::as_str) else {
            continue;
        };
        if at != own
            && events
                .get(at)
                .is_none_or(|known| sent(known) < sent(&event))
        {
            events.insert(at.to_owned(), event);
        }
    }
}

/// The call as it runs.
struct Call {
    driver: Arc<Driver>,
    media: Media,
    room_id: String,
    own: (String, String),
    /// The transport this device's membership names.
    transport: Value,
    /// What the account's homeserver offers.
    home: Arc<Home>,
    tokens: Arc<Tokens>,
    /// The room is. Decided once, as the call begins: a call does not change
    /// under those in it.
    encrypted: bool,
    begin: Begin,
}

impl Call {
    fn step(&self, what: &str) {
        (self.media)(ToMedia::Step {
            what: what.to_owned(),
        });
    }

    /// Carries out what `Servers` decided. Tokens are asked for beside the
    /// call, which goes on meanwhile; `answers` takes them.
    fn carry_out(&self, acts: Vec<Act>, answers: &mpsc::UnboundedSender<Answered>) {
        for act in acts {
            match act {
                Act::Ask(place) => {
                    let (tokens, answers) = (self.tokens.clone(), answers.clone());
                    spawn(async move {
                        let asked = tokens.token(&place).await;
                        if let Err(error) = &asked {
                            tracing::warn!(error = %error.message, "no token for a media server");
                        }
                        let _ = answers.send((place, asked.ok()));
                    });
                }
                Act::Connect {
                    server,
                    url,
                    token,
                    publish,
                    elsewhere,
                } => (self.media)(ToMedia::Connect {
                    server,
                    url,
                    token: token.0,
                    publish,
                    encrypted: self.encrypted,
                    elsewhere,
                }),
                Act::Close(server) => (self.media)(ToMedia::Close { server }),
                Act::Peers { server, identities } => {
                    (self.media)(ToMedia::Peers { server, identities });
                }
            }
        }
    }

    /// Sends an event to the room, once.
    fn send(&self, event: Value) {
        let driver = self.driver.clone();
        spawn(async move {
            if let Err(error) = driver.ask("send_event", event).await {
                tracing::info!(error = %error.message, "an event of the call did not go out");
            }
        });
    }

    /// Rings the others for that membership, again until the ring is out.
    fn ring(
        &self,
        membership: String,
        lasts_ms: u64,
        begun: Instant,
        tell: &mpsc::UnboundedSender<Rung>,
    ) -> Aborting {
        let (driver, tell) = (self.driver.clone(), tell.clone());
        let (room_id, video) = (self.room_id.clone(), self.begin.video);
        Aborting(spawn(async move {
            let others = rung_in(&driver.active, &room_id).await;
            // Always as the same request: it is one ring however often it
            // arrives, so that a decline is known as one of it.
            let request = TransactionId::new();
            let mut pause = RING_AGAIN;
            loop {
                let told = notification(&membership, Ring::Ring, lasts_ms, video, now_ms());
                match driver.send_as(&room_id, told, &request).await {
                    Ok(event) => {
                        // Now, not when the sending began, which can take
                        // seconds: they are not left while they still ring.
                        let at = passed_ms(begun);
                        let _ = tell.send(Rung { event, others, at });
                        return;
                    }
                    Err(error) => {
                        tracing::warn!(error = %error.message, "the ring did not go out");
                        if error.final_answer() {
                            return;
                        }
                        sleep(pause).await;
                        // What did not reach the homeserver cost it nothing.
                        if !error.held {
                            pause *= 2;
                        }
                    }
                }
            }
        }))
    }

    /// Sends the key as it is.
    fn send_key(&self, key: &OwnKey, to: &Recipients) {
        if to.is_empty() {
            return;
        }
        let content = key.message(&self.room_id, &self.own.0, &self.own.1);
        let mut messages: BTreeMap<&str, BTreeMap<&str, Value>> = BTreeMap::new();
        for (user, device) in to {
            messages
                .entry(user)
                .or_default()
                .insert(device, content.clone());
        }
        let data = json!({ "type": KEYS, "encrypted": true, "messages": messages });
        let (driver, media) = (self.driver.clone(), self.media.clone());
        let (index, devices) = (key.index, to.len());
        spawn(async move {
            // The bridge tries again what did not go out.
            match driver.ask("send_to_device", data).await {
                Ok(_) => media(ToMedia::Step {
                    what: format!("key {index} sent to {devices}"),
                }),
                Err(error) => {
                    tracing::info!(error = %error.message, "a key did not go out");
                    // It may have, where no answer came in time.
                    media(ToMedia::Step {
                        what: format!("key {index} not known to be sent"),
                    });
                }
            }
        });
    }

    fn give_own_key(&self, key: &OwnKey) {
        (self.media)(ToMedia::OwnKey {
            index: key.index,
            key: key.key.clone(),
        });
    }

    async fn run(
        self,
        mut heard: mpsc::UnboundedReceiver<Heard>,
        mut said: mpsc::UnboundedReceiver<FromMedia>,
        mut events: HashMap<String, Value>,
        state_key: String,
    ) -> Result<(), Refused> {
        // The time of the call, which nobody can set back.
        let begun = Instant::now();
        let now = || passed_ms(begun);
        let mut key = OwnKey::first(now())?;
        if self.encrypted {
            self.give_own_key(&key);
            (self.media)(ToMedia::UseOwnKey { index: key.index });
        }

        let (joined, mut joins) = mpsc::unbounded_channel();
        let (tell_left, left) = watch::channel(None);
        let delay: Arc<Mutex<Option<String>>> = Arc::default();
        let membership = Membership {
            driver: self.driver.clone(),
            room_id: self.room_id.clone(),
            key: state_key.clone(),
            transport: self.transport.clone(),
            video: self.begin.video,
            left,
            delay: delay.clone(),
            written: Arc::default(),
            joined,
        };
        let kept = Aborting(spawn(membership.keep()));

        let member_id = self.tokens.member_id();
        let mut names = Vec::from(hashed_identities(&self.own.0, &self.own.1, &member_id));
        names.push(member_id);
        // As a call service knows it, and as a homeserver does (MSC4195).
        let mut servers = Servers::new(names);
        let (answers, mut answered) = mpsc::unbounded_channel();
        self.carry_out(servers.look(now()), &answers);

        // Keys go out once this device is in the call: the others take no
        // key from a device that is not.
        let mut in_call = false;
        // This device's membership, as the room's state last had it.
        let mut held: Option<String> = None;
        let mut there = peers(&events, &self.own, &self.home);
        let mut early: Vec<(String, String, u8, Secret)> = Vec::new();
        let mut use_next: Option<(u8, Instant)> = None;
        let mut look = true;
        let mut unreachable = 0;
        let mut shown = Vec::new();
        let mut own_since = None;
        let mut hands = Hands::default();
        let mut hand_up = false;
        let mut presses = 0;
        let (tell_hand, wanted) = watch::channel(Wish::default());
        let _hand = Aborting(spawn(keep_hand(self.driver.clone(), wanted)));
        let mut ring = self.begin.ring.filter(|_| there.is_empty());
        let mut ringing: Option<Ringing> = None;
        let mut told_ringing = false;
        // Sends the ring; a new one takes its place.
        let mut rings = None;
        // The membership it is of.
        let mut rung_for = None;
        let (tell_rung, mut rung) = mpsc::unbounded_channel();
        let (tell_came, mut came) = mpsc::unbounded_channel();
        let (tell_past, mut past) = mpsc::unbounded_channel();
        if !there.is_empty() {
            let driver = self.driver.clone();
            spawn(async move {
                let data = json!({ "type": hands::REACTION, "limit": PAST_REACTIONS });
                match driver.ask("org.matrix.msc2876.read_events", data).await {
                    Ok(answer) => drop(tell_past.send(answer)),
                    Err(error) => {
                        tracing::info!(error = %error.message, "raised hands were not read");
                    }
                }
            });
        }
        loop {
            if !there.is_empty() {
                (ringing, rings) = (None, None);
            }
            if ringing.as_ref().is_some_and(Ringing::is_declined) {
                self.step("declined");
                break;
            }
            // It goes up anew when this device has to come into the call anew.
            let hand = Wish {
                at: held.clone().filter(|_| hand_up),
                presses,
            };
            tell_hand.send_if_modified(|told| {
                let other = *told != hand;
                *told = hand;
                other
            });
            if look {
                // Once in the call, this device keeps its place on its own
                // screen until it leaves, also while others miss it.
                let now = own_place(&events, &self.own);
                own_since = own_since.or(now.as_ref().map(|(since, _)| *since));
                let held = own_since.map(|since| (since, now.and_then(|(_, event)| event)));
                let all = people(&there, &self.own, held, &hands);
                if all != shown {
                    shown.clone_from(&all);
                    (self.media)(ToMedia::People(all));
                }
            }
            let sounds = ringing.as_ref().is_some_and(|ring| ring.sounds(now()));
            if sounds != told_ringing {
                told_ringing = sounds;
                (self.media)(ToMedia::Ringing(sounds));
            }
            if look && in_call {
                let nowhere = there.values().filter(|peer| peer.place.is_none()).count();
                if nowhere != unreachable {
                    unreachable = nowhere;
                    self.step(&format!("no way to {nowhere}"));
                }
                let mut placed: Vec<_> = there
                    .iter()
                    .filter_map(|((user, _), peer)| {
                        let place = peer.place.clone()?;
                        Some((
                            peer.joined_ts,
                            (user.as_str(), place, peer.identities.clone()),
                        ))
                    })
                    .collect();
                placed.sort_by_key(|(joined, _)| *joined);
                let placed = placed.into_iter().map(|(_, peer)| peer);
                self.carry_out(servers.peers(placed, now()), &answers);
                match key.step(&there, now()) {
                    KeyStep::Keep => {}
                    _ if !self.encrypted => {}
                    KeyStep::Share(to) => self.send_key(&key, &to),
                    KeyStep::Renew(to) => {
                        key.renew(now())?;
                        self.give_own_key(&key);
                        self.send_key(&key, &to);
                        let at = Instant::now() + KEY_ARRIVES;
                        use_next = Some((key.index, at));
                    }
                }
                early.retain(|(user, device, index, bytes)| {
                    let peer = there.get(&(user.clone(), device.clone()));
                    if let Some(peer) = peer {
                        self.give_peer_key(peer, *index, bytes);
                    }
                    peer.is_none()
                });
            }
            look = false;
            let switch = async {
                match use_next {
                    Some((_, at)) => {
                        sleep(at.saturating_duration_since(Instant::now())).await;
                    }
                    None => std::future::pending().await,
                }
            };
            let due = async {
                match servers.next_look(now()) {
                    Some(at) => sleep(Duration::from_millis(at.saturating_sub(now()))).await,
                    None => std::future::pending().await,
                }
            };
            let turn = ringing.as_ref().and_then(|ring| ring.next(now()));
            let ring_turns = async {
                match turn {
                    Some(at) => sleep(Duration::from_millis(at.saturating_sub(now()))).await,
                    None => std::future::pending().await,
                }
            };
            // Nobody says so when a membership runs out.
            let ends = there.values().map(|peer| peer.expires_ts).min();
            let over = async {
                match ends {
                    Some(at) => {
                        let left = Duration::from_millis(at.saturating_sub(now_ms()) + 1);
                        // Not all of a long time at once: the clock can be set.
                        sleep(left.min(Duration::from_secs(60))).await;
                    }
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                () = over => if ends.is_some_and(|at| at <= now_ms()) {
                    there = peers(&events, &self.own, &self.home);
                    look = true;
                },
                () = switch => if let Some((index, _)) = use_next.take() {
                    (self.media)(ToMedia::UseOwnKey { index });
                },
                () = due => self.carry_out(servers.look(now()), &answers),
                () = ring_turns => if ringing.as_mut().is_some_and(|ring| ring.asks(now())) {
                    let (active, room_id) = (self.driver.active.clone(), self.room_id.clone());
                    let tell = tell_came.clone();
                    spawn(async move {
                        let _ = tell.send(memberships(&active, &room_id).await);
                    });
                },
                Some(asked) = came.recv() => if let Some(ring) = &mut ringing {
                    let Some(asked) = asked else {
                        ring.not_said(now());
                        continue;
                    };
                    // Whoever is there by its word is in the call from now on,
                    // until the sync tells otherwise: it is asked once.
                    take_newer(&mut events, asked, &state_key);
                    there = peers(&events, &self.own, &self.home);
                    look = true;
                    if there.is_empty() {
                        self.step("not answered");
                        break;
                    }
                },
                Some(out) = rung.recv() => if let Some(ring) = &mut ringing {
                    self.step("rings");
                    ring.went_out(out);
                },
                Some((place, admission)) = answered.recv() => {
                    if admission.is_some() {
                        self.step("token");
                    }
                    self.carry_out(servers.answered(&place, admission, now()), &answers);
                }
                Some(answer) = past.recv() => {
                    let read = answer.get("events").and_then(Value::as_array);
                    for event in read.into_iter().flatten() {
                        hands.heard(event);
                    }
                    look = true;
                }
                Some(membership) = joins.recv() => {
                    self.step("joined");
                    if let Some(membership) = membership {
                        match ring.take() {
                            Some(Ring::Ring) => ringing = Some(Ringing::new(now())),
                            Some(ring) => self.send(notification(
                                &membership, ring, RINGS_MS, self.begin.video, now_ms(),
                            )),
                            None => {}
                        }
                        if let Some(ring) = &mut ringing {
                            ring.stopped();
                            rung_for = Some(membership.clone());
                            rings = ring
                                .lasts(now())
                                .map(|lasts| self.ring(membership, lasts, begun, &tell_rung));
                        }
                    }
                    // Whoever saw this device leave gets its key again.
                    key.holders.clear();
                    in_call = true;
                    look = true;
                }
                news = heard.recv() => match news {
                    Some(Heard::State(state)) => {
                        for event in state {
                            if event.get("type").and_then(Value::as_str) != Some(MEMBERSHIP) {
                                continue;
                            }
                            let Some(at) = event.get("state_key").and_then(Value::as_str) else {
                                continue;
                            };
                            if at == state_key {
                                let empty = event
                                    .get("content")
                                    .and_then(Value::as_object)
                                    .is_none_or(serde_json::Map::is_empty);
                                // The news can be of the one before.
                                if empty && gone(&held, &rung_for) && let Some(ring) = &mut ringing {
                                    ring.stopped();
                                    rings = None;
                                }
                                if empty && held.is_some() {
                                    let _ = tell_left.send(held.take());
                                }
                                held = (!empty).then(|| event_id(&event)).flatten();
                            }
                            events.insert(at.to_owned(), event);
                        }
                        there = peers(&events, &self.own, &self.home);
                        look = true;
                    }
                    Some(Heard::Key(message)) if !self.encrypted => drop(message),
                    Some(Heard::Key(message)) => if let Some(sent) = peer_key(&message) {
                        self.step(&format!("key of {} bytes", sent.3.len()));
                        match there.get(&(sent.0.clone(), sent.1.clone())) {
                            Some(peer) => self.give_peer_key(peer, sent.2, &sent.3),
                            None => {
                                early.push(sent);
                                if early.len() > 64 {
                                    early.remove(0);
                                }
                            }
                        }
                    },
                    Some(Heard::Event(event)) => {
                        if let Some(ring) = &mut ringing {
                            ring.heard(&event);
                        }
                        // Its own reaction this device showed as it was sent.
                        if let Some(reaction) = hands.heard(&event)
                            && held.as_ref() != Some(&reaction.membership)
                            && let Some(((user, device), _)) = there.iter().find(|((user, _), peer)| {
                                *user == reaction.sender
                                    && peer.event_id.as_ref() == Some(&reaction.membership)
                            })
                        {
                            (self.media)(ToMedia::Reaction {
                                user_id: user.clone(),
                                device_id: device.clone(),
                                emoji: reaction.emoji,
                            });
                        }
                        look = true;
                    }
                    Some(Heard::Ended(refused)) => return Err(refused),
                    Some(_) => {}
                    None => return Err(Refused::new("the call's driver is gone")),
                },
                told = said.recv() => match told {
                    Some(FromMedia::Connected(server)) => {
                        self.carry_out(servers.connected(server, now()), &answers);
                    }
                    Some(FromMedia::Lost(server)) => {
                        self.carry_out(servers.lost(server, now()), &answers);
                    }
                    Some(FromMedia::Hand(up)) => {
                        hand_up = up;
                        presses += 1;
                    }
                    Some(FromMedia::React { emoji, name }) => if let Some(membership) = &held {
                        self.send(hands::react(membership, &emoji, &name));
                        (self.media)(ToMedia::Reaction {
                            user_id: self.own.0.clone(),
                            device_id: self.own.1.clone(),
                            emoji,
                        });
                    },
                    Some(FromMedia::HangUp) | None => break,
                },
            }
        }
        drop((kept, rings));
        self.leave(delay, state_key).await;
        Ok(())
    }

    fn give_peer_key(&self, peer: &Peer, index: u8, key: &Secret) {
        (self.media)(ToMedia::PeerKey {
            identities: peer.identities.clone(),
            index,
            key: key.clone(),
        });
    }

    /// Leaves: the leave that waits goes out now, or a new one. What does not
    /// work here the backend does once the stream is closed.
    async fn leave(&self, delay: Arc<Mutex<Option<String>>>, state_key: String) {
        let waiting = delay.lock().unwrap().take();
        if let Some(delay_id) = waiting {
            let data = json!({ "delay_id": delay_id, "action": "send" });
            let sent = self
                .driver
                .ask("org.matrix.msc4157.update_delayed_event", data)
                .await;
            if sent.is_ok() {
                return;
            }
        }
        let data = json!({ "type": MEMBERSHIP, "state_key": state_key, "content": {} });
        if let Err(error) = self.driver.ask("send_event", data).await {
            tracing::info!(error = %error.message, "the leave goes on in the background");
        }
    }
}

impl Active {
    /// Joins the call of `room_id`.
    pub(crate) fn own_call(
        self: &Arc<Self>,
        room_id: String,
        begin: Begin,
        proxy: Option<String>,
        media: Media,
    ) -> OwnCall {
        let (say, said) = mpsc::unbounded_channel();
        let active = self.clone();
        let task = spawn(async move {
            let ended = run(active, room_id, begin, proxy, media.clone(), said).await;
            media(match ended {
                Ok(()) => ToMedia::Ended {
                    why: "hung up".to_owned(),
                    code: None,
                },
                Err(error) => ToMedia::Ended {
                    code: Some(error.kind.unwrap_or(ErrorCode::Internal)),
                    why: error.message,
                },
            });
        });
        OwnCall { say, task }
    }
}

async fn run(
    active: Arc<Active>,
    room_id: String,
    begin: Begin,
    proxy: Option<String>,
    media: Media,
    said: mpsc::UnboundedReceiver<FromMedia>,
) -> Result<(), Refused> {
    let room = active
        .room(&room_id)
        .map_err(|error| Refused::new(error.message))?;
    let own = (active.user_id.to_string(), active.device_id());
    let state_key = active
        .own_call_key(&room)
        .ok_or_else(|| Refused::new("this device has no ID"))?;

    // The `call` stream, with this code in the place of a page.
    let (sink, mut downs) = mpsc::unbounded_channel();
    let conn = Connection::new(Arc::new(move |down| {
        let _ = sink.send(down);
    }));
    let driver = Arc::new(Driver {
        active: active.clone(),
        conn: conn.clone(),
        call_id: Mutex::default(),
        waiting: Mutex::default(),
    });
    let emitter = Emitter::new(conn.clone(), 1);
    let params = CallParams {
        room_id: room_id.clone(),
        widget_id: WIDGET_ID.to_owned(),
        url: WIDGET_URL.to_owned(),
        answering: begin.answering.clone(),
        launch: begin.launch.clone(),
    };
    let _stream = Aborting(spawn(async move {
        if let Err(error) = active.call_stream(params, &emitter).await {
            emitter.end(error);
        }
    }));

    // Takes in all the driver says, answers it, and passes on what the call
    // needs, so that whoever waits for an answer gets it meanwhile.
    let (tell, mut heard) = mpsc::unbounded_channel();
    let (tell_openid, openid) = mpsc::unbounded_channel();
    let (listener, wanted) = (driver.clone(), capabilities(&state_key));
    let _pump = Aborting(spawn(async move {
        while let Some(down) = downs.recv().await {
            let Some((news, request)) = listener.heard(down) else {
                continue;
            };
            if let Some(request) = request {
                let response = match &news {
                    Heard::Capabilities => json!({ "capabilities": wanted }),
                    _ => json!({}),
                };
                listener.answer(request, response).await;
            }
            match news {
                Heard::OpenId(told) => {
                    let _ = tell_openid.send(told);
                }
                news => {
                    let _ = tell.send(news);
                }
            }
        }
    }));

    // The driver starts, asks what this code wants, and tells the state.
    let mut events = HashMap::new();
    let begun = async {
        let mut agreed = false;
        loop {
            match heard.recv().await {
                Some(Heard::Started) => {
                    let driver = driver.clone();
                    spawn(async move {
                        let _ = driver.ask("content_loaded", json!({})).await;
                    });
                }
                Some(Heard::Agreed) => agreed = true,
                Some(Heard::State(state)) if agreed => return Ok(state),
                Some(Heard::Ended(refused)) => return Err(refused),
                Some(_) => {}
                None => return Err(Refused::new("the call's driver is gone")),
            }
        }
    };
    let state = timeout(begun, START_WAIT)
        .await
        .map_err(|_| Refused::new("the call's driver did not start"))??;
    for event in state {
        if event.get("type").and_then(Value::as_str) == Some(MEMBERSHIP)
            && let Some(key) = event.get("state_key").and_then(Value::as_str)
        {
            events.insert(key.to_owned(), event);
        }
    }
    media(ToMedia::Step {
        what: "started".to_owned(),
    });

    let offered = driver
        .ask("org.matrix.msc4515.get_rtc_transports", json!({}))
        .await?;
    let offered: Vec<Value> = offered
        .get("rtc_transports")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|transport| is_livekit_kind(transport) && livekit_usable(transport))
        .cloned()
        .collect();
    let transport = offered
        .first()
        .cloned()
        .ok_or_else(|| Refused::new("the homeserver offers no media server"))?;

    // Asked for where it is not known: a room taken for a plain one would have
    // its call sent without a key.
    let encrypted = match room.latest_encryption_state().await {
        Ok(EncryptionState::NotEncrypted) => false,
        Err(_) | Ok(EncryptionState::Unknown) => {
            return Err(Refused::new("whether the room is encrypted is not known"));
        }
        Ok(_) => true,
    };
    let home = Home::new(&transport, &own.0, &offered)
        .ok_or_else(|| Refused::new("the media server is not at an address to be opened"))?;
    let home = Arc::new(home);
    let tokens = Arc::new(Tokens {
        driver: driver.clone(),
        room_id: room_id.clone(),
        own: own.clone(),
        openid: tokio::sync::Mutex::new(openid),
        proxy,
        home: home.clone(),
        newer: Newer::default(),
    });
    let call = Call {
        driver,
        media,
        room_id,
        own,
        transport,
        home,
        tokens,
        encrypted,
        begin,
    };
    call.run(heard, said, events, state_key).await
}

#[cfg(test)]
mod tests {
    use super::*;

    const USER: &str = "@ada:example.org";

    fn device(name: &str) -> (String, String) {
        (USER.to_owned(), name.to_owned())
    }

    fn there(devices: &[(&str, u64)]) -> Peers {
        devices
            .iter()
            .map(|(name, joined_ts)| {
                let peer = Peer {
                    joined_ts: *joined_ts,
                    expires_ts: u64::MAX,
                    event_id: None,
                    identities: vec![format!("{USER}:{name}")],
                    place: None,
                };
                (device(name), peer)
            })
            .collect()
    }

    /// What this device writes is what the backend lets a call write, and
    /// what everyone reading it counts.
    #[test]
    fn the_membership_written_is_one_a_call_may_write() {
        let service =
            json!({ "type": "livekit", "livekit_service_url": "https://rtc.example.org" });
        let media = json!({ "type": "m.livekit", "url": "wss://sfu.example.org" });
        for transport in [service, media] {
            for created in [None, Some(now_ms() - 1000)] {
                let content = own_membership(
                    USER,
                    "PHONE",
                    "!room:example.org",
                    &transport,
                    true,
                    LASTS_MS,
                    created,
                );
                let key = format!("_{USER}_PHONE_m.call");
                assert!(
                    crate::account::membership::writable(&content, USER, "PHONE", &key),
                    "{content}"
                );
                assert_eq!(content["foci_preferred"][0]["type"], "livekit");
            }
        }
    }

    #[test]
    fn whoever_comes_gets_a_fresh_key_and_whoever_left_has_none_of_the_next() {
        let mut key = OwnKey::first(1000).unwrap();
        assert_eq!(key.step(&there(&[]), 1000), KeyStep::Keep);
        // Someone comes while the key is fresh, and is told once.
        let one = there(&[("A", 1)]);
        assert_eq!(key.step(&one, 2000), KeyStep::Share(vec![device("A")]));
        assert_eq!(key.step(&one, 3000), KeyStep::Keep);
        // Another later: a new key, for both.
        let two = there(&[("A", 1), ("B", 2)]);
        let both = vec![device("A"), device("B")];
        assert_eq!(key.step(&two, 60_000), KeyStep::Renew(both.clone()));
        let (index, old) = (key.index, key.key.clone());
        key.renew(60_000).unwrap();
        assert_eq!(key.index, index + 1);
        assert_ne!(*key.key, *old);
        // One leaves, however fresh the key is.
        assert_eq!(key.step(&one, 60_001), KeyStep::Renew(vec![device("A")]));
        // The same device came back between two looks.
        let back = there(&[("A", 9)]);
        assert_eq!(key.step(&back, 60_002), KeyStep::Renew(vec![device("A")]));
        // Everyone left: nobody to send it to, and still another key.
        assert_eq!(key.step(&there(&[]), 60_003), KeyStep::Renew(vec![]));
    }

    /// The test vector of MSC4195.
    #[test]
    fn the_hashed_names_are_the_proposals_and_the_call_services() {
        assert_eq!(
            hashed_identities("@alice:example.com", "DEVICE", "memberABC"),
            [
                "M3VnsLXrkbxIDINXO64u8PZzFyD9ZYFiQULR2dshWYs",
                "lwZwzslDeNc9ntK/hT0YfCSFmepFF2SMMVNMTuwfnl4",
            ]
        );
    }

    fn membership(user: &str, device: &str, at: &str, selection: &str, made: u64) -> Value {
        let service = format!("https://{at}");
        json!({
            "type": MEMBERSHIP, "sender": user, "state_key": format!("_{user}_{device}_m.call"),
            "event_id": format!("$e{made}"), "origin_server_ts": now_ms() - 60_000 + made,
            "content": {
                "application": "m.call", "call_id": "", "scope": "m.room", "device_id": device,
                "expires": LASTS_MS,
                "focus_active": { "type": "livekit", "focus_selection": selection },
                "foci_preferred": [{ "type": "livekit", "livekit_service_url": service }],
            },
        })
    }

    /// Everyone but this device, at own.org.
    fn those_of(events: Vec<Value>) -> Peers {
        let own = json!({ "type": "livekit", "livekit_service_url": "https://own.org" });
        let home = Home::new(&own, USER, std::slice::from_ref(&own)).unwrap();
        let events = events
            .into_iter()
            .map(|event| (event["state_key"].as_str().unwrap().to_owned(), event))
            .collect();
        peers(&events, &device("PHONE"), &home)
    }

    #[test]
    fn a_device_whose_id_reads_as_two_names_does_not_count() {
        for id in ["X\n@bob:bob.org:BOB", "X\r@bob:bob.org:BOB", "X\u{85}Y"] {
            let event = membership("@eve:eve.org", id, "eve.org", "multi_sfu", 1);
            assert!(those_of(vec![event]).is_empty(), "{id:?}");
        }
    }

    #[test]
    fn who_says_so_is_looked_for_where_the_oldest_is() {
        let place = |peers: &Peers, user: &str| {
            let mut found = peers.iter().filter(|((name, _), _)| name == user);
            found.next().unwrap().1.place.clone()
        };
        let old = || membership("@old:old.org", "OLD", "old.org", "oldest_membership", 1);
        let bob = |selection| membership("@bob:bob.org", "BOB", "bob.org", selection, 2);
        let there = those_of(vec![old(), bob("oldest_membership")]);
        assert_eq!(place(&there, "@bob:bob.org"), place(&there, "@old:old.org"));
        let there = those_of(vec![old(), bob("multi_sfu")]);
        assert_ne!(place(&there, "@bob:bob.org"), place(&there, "@old:old.org"));
        // This device can be the oldest.
        let own = membership(USER, "PHONE", "own.org", "multi_sfu", 0);
        let there = those_of(vec![own, old(), bob("oldest_membership")]);
        assert_eq!(place(&there, "@bob:bob.org"), Some(Place::Own));
        assert_eq!(there.len(), 2);
    }

    #[test]
    fn a_call_rings_as_other_clients_ring() {
        let content = notification("$in", Ring::Ring, RINGS_MS, false, 5)["content"].take();
        assert_eq!(content["notification_type"], "ring");
        assert_eq!(content["m.call.intent"], "audio");
        assert_eq!(content["m.relates_to"]["event_id"], "$in");
        assert_eq!(content["lifetime"], 90_000);
        let begin = |text: &str| serde_json::from_str::<Begin>(text).unwrap().ring;
        assert_eq!(
            begin(r#"{ "ring": "notification" }"#),
            Some(Ring::Notification)
        );
        assert_eq!(begin("{}"), None);
    }

    #[test]
    fn everybody_is_told_whoever_came_first_at_the_front() {
        let own = (USER.to_owned(), "PHONE".to_owned());
        let events = [
            membership("@zed:zed.org", "ZED", "zed.org", "multi_sfu", 1),
            membership(USER, "PHONE", "own.org", "multi_sfu", 2),
            membership("@bob:bob.org", "BOB", "bob.org", "multi_sfu", 3),
        ];
        let there = those_of(events.to_vec());
        let by_key = |events: &[Value]| -> HashMap<String, Value> {
            let key = |event: &Value| event["state_key"].as_str().unwrap().to_owned();
            events
                .iter()
                .map(|event| (key(event), event.clone()))
                .collect()
        };
        let mut hands = Hands::default();
        let mut hand = hands::raise("$e3");
        hand["event_id"] = "$hand".into();
        hand["sender"] = "@bob:bob.org".into();
        hand["origin_server_ts"] = 7.into();
        hands.heard(&hand);
        let all = people(&there, &own, own_place(&by_key(&events), &own), &hands);
        let shown: Vec<_> = all
            .iter()
            .map(|one| (one.device_id.as_str(), one.own))
            .collect();
        assert_eq!(shown, [("ZED", false), ("PHONE", true), ("BOB", false)]);
        assert_eq!((all[1].hand, all[2].hand), (None, Some(7)));
        assert_eq!(all[0].names, ["@zed:zed.org:ZED"]);
        // Before this device is in the call it is nobody there.
        let before = own_place(&by_key(&events[..1]), &own);
        assert_eq!(people(&there, &own, before, &hands).len(), 2);
    }

    #[test]
    fn a_leave_told_twice_is_one() {
        let event = |id: &str| Some(id.to_owned());
        assert!(gone(&event("$first"), &event("$first")));
        // Told by the state after the next membership was written.
        assert!(!gone(&event("$first"), &event("$second")));
        assert!(!gone(&None, &None));
    }

    #[test]
    fn whoever_left_the_room_is_not_in_its_call() {
        let member = |who: &str, is: &str| {
            json!({ "type": "m.room.member", "state_key": who, "sender": who,
                "content": { "membership": is } })
        };
        let in_call = |who: &str| json!({ "type": MEMBERSHIP, "state_key": who, "sender": who });
        let state = vec![
            in_call("@left:example.org"),
            in_call("@ben:example.org"),
            in_call("@unknown:example.org"),
            member("@left:example.org", "leave"),
            member("@ben:example.org", "join"),
            json!({ "type": "m.room.name", "state_key": "", "sender": "@ben:example.org" }),
        ];
        assert_eq!(of_the_joined(state), [in_call("@ben:example.org")]);
    }

    #[test]
    fn what_was_asked_for_takes_the_place_of_older_news_only() {
        let event = |at: &str, sent: u64| json!({ "state_key": at, "origin_server_ts": sent });
        let mut events: HashMap<_, _> = [("old", 1), ("new", 9), ("own", 1)]
            .map(|(at, sent)| (at.to_owned(), event(at, sent)))
            .into();
        let asked = ["old", "new", "own", "another"].map(|at| event(at, 5));
        take_newer(&mut events, asked.to_vec(), "own");
        let sent = |at: &str| events[at]["origin_server_ts"].as_u64().unwrap();
        assert_eq!(["old", "new", "own", "another"].map(sent), [5, 9, 1, 5]);
    }

    #[test]
    fn the_index_begins_again_after_the_last() {
        let mut key = OwnKey::first(0).unwrap();
        key.index = 255;
        key.renew(0).unwrap();
        assert_eq!(key.index, 0);
    }

    #[test]
    fn a_key_is_read_with_and_without_padding_and_in_both_places() {
        let own = OwnKey::first(0).unwrap();
        let read = |content: Value| peer_key(&json!({ "sender": USER, "content": content }));
        let content = own.message("!room:example.org", USER, "PHONE");
        let (user, name, index, bytes) = read(content.clone()).unwrap();
        assert_eq!(
            (user, name, index),
            (USER.to_owned(), "PHONE".to_owned(), 0)
        );
        assert_eq!(*bytes, *own.key);

        let mut padded = content.clone();
        let text = general_purpose::STANDARD.encode([7; 16]);
        assert!(text.ends_with('='));
        padded["media_key"]["key"] = Value::from(text);
        assert_eq!(*read(padded).unwrap().3, vec![7; 16]);

        let mut old = content.clone();
        old.as_object_mut().unwrap().remove("media_key");
        assert_eq!(*read(old).unwrap().3, *own.key);

        for (at, bad) in [
            ("key", json!("AAAA")),
            ("key", json!("*")),
            ("index", json!(256)),
        ] {
            let mut wrong = content.clone();
            wrong["media_key"][at] = bad;
            assert!(read(wrong).is_none());
        }
    }

    #[test]
    fn a_device_is_known_by_the_name_its_way_to_the_media_server_gives() {
        let content = |focus: Value| json!({ "foci_preferred": [focus] });
        let plain = format!("{USER}:PHONE");
        let hashes = hashed_identities(USER, "PHONE", &plain);
        let names = |focus: Value| identities(USER, "PHONE", &plain, &content(focus));
        let (service, url) = ("https://rtc.example.org", "wss://sfu.example.org");
        assert_eq!(
            names(json!({ "type": "livekit", "livekit_service_url": service })),
            std::slice::from_ref(&plain)
        );
        assert_eq!(names(json!({ "type": "livekit", "url": url })), hashes);
        assert_eq!(
            names(json!({ "type": "livekit", "url": url, "livekit_service_url": service })),
            [std::slice::from_ref(&plain), &hashes].concat()
        );
    }
}
