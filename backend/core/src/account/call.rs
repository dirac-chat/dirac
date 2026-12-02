//! Calls: the SDK's widget driver runs Element Call's Matrix side. The UI
//! posts the widget's messages here (`call.fromWidget`) and the `call`
//! stream carries the driver's messages back.
//!
//! One account has one call at a time, whichever connection hosts it: every
//! tab of a browser shares the account's device, and two widgets on one
//! device would write the same call membership and fight over it.
//!
//! A few requests of the widget are answered here instead of by the driver:
//!
//! - the RTC transports, from the homeserver with `.well-known` as the
//!   fallback whenever the homeserver has none that works, where the SDK
//!   falls back only when the endpoint does not exist;
//! - avatars, as checked raster thumbnails of 2 MiB at most: the widget turns
//!   what it gets into a `blob:` address of the app's own origin, so an HTML
//!   or SVG file must never get through;
//! - LiveKit token requests (MSC4533) that name another room are refused,
//!   since the driver passes the room the widget names to the homeserver.

use std::sync::{
    Arc, Mutex, Weak,
    atomic::{AtomicU64, Ordering},
};

use dirac_protocol::{
    BackendError, ErrorCode,
    calls::{CallParams, CallUpdate, FromWidgetParams, RtcTransports},
};
use futures_util::future::{Either, select};
use matrix_sdk::{
    Room,
    executor::{JoinHandle, spawn},
    media::{MediaFormat, MediaRequestParameters, MediaThumbnailSettings},
    reqwest::Method,
    ruma::{
        OwnedMxcUri, OwnedRoomId, UInt,
        events::{MessageLikeEventType, StateEventType, ToDeviceEventType, room::MediaSource},
        serde::{Base64, base64::Standard},
    },
    widget::{
        Capabilities, CapabilitiesProvider, WidgetDriver, WidgetDriverHandle, WidgetSettings,
    },
};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::Active;
use crate::{
    conn::{Connection, Emitter},
    error::{Context, Result},
};

/// The call this account runs, if any.
#[derive(Default)]
pub(crate) struct Calls {
    current: Arc<Mutex<Option<Running>>>,
    next: AtomicU64,
}

struct Running {
    id: String,
    room_id: OwnedRoomId,
    /// The connection that hosts the widget.
    conn: Weak<Connection>,
    driver: Arc<WidgetDriverHandle>,
    /// Answers given here, for the widget.
    answers: mpsc::UnboundedSender<String>,
    /// The call membership the widget holds in the room.
    held: Held,
    task: JoinHandle<()>,
}

/// A call membership a widget holds: its event type and state key.
type Held = Arc<Mutex<Option<(String, String)>>>;

/// The event types of call memberships.
const MEMBERSHIP_TYPES: [&str; 2] = ["org.matrix.msc3401.call.member", "m.call.member"];

/// What a widget request does to the account's call membership: held under
/// an event type and state key, given up (`Some(None)`), or nothing (`None`).
/// A delayed one is the homeserver's leave for later, not a change now.
fn membership_change(request: &Value) -> Option<Option<(String, String)>> {
    if request.get("action").and_then(Value::as_str) != Some("send_event") {
        return None;
    }
    let data = request.get("data")?;
    let event_type = data.get("type")?.as_str()?;
    let state_key = data.get("state_key")?.as_str()?;
    if !MEMBERSHIP_TYPES.contains(&event_type)
        || data.get("delay").is_some()
        || data.get("parent_delay_id").is_some()
    {
        return None;
    }
    let holds = data
        .get("content")
        .and_then(Value::as_object)
        .is_some_and(|content| !content.is_empty());
    Some(holds.then(|| (event_type.to_owned(), state_key.to_owned())))
}

/// Whether a task can be started here: not while the runtime shuts down.
#[cfg(not(target_family = "wasm"))]
fn can_spawn() -> bool {
    tokio::runtime::Handle::try_current().is_ok()
}
#[cfg(target_family = "wasm")]
fn can_spawn() -> bool {
    true
}

impl Drop for Running {
    fn drop(&mut self) {
        // The driver's own task ends with it; its handle is dropped with us.
        self.task.abort();
    }
}

/// Ends the call it names when the stream that runs it goes, however it
/// goes: closed, ended, or its connection lost.
struct Ending {
    current: Arc<Mutex<Option<Running>>>,
    id: String,
    room: Room,
    held: Held,
}

impl Drop for Ending {
    fn drop(&mut self) {
        let mut current = self.current.lock().unwrap();
        if current
            .as_ref()
            .is_some_and(|running| running.id == self.id)
        {
            current.take();
        }
        // A call that took this one's place in the room writes the same
        // membership itself.
        let replaced = current
            .as_ref()
            .is_some_and(|running| running.room_id == self.room.room_id());
        drop(current);
        // The widget went away without leaving (its tab was closed while
        // another kept the backend): the call is left for it, rather than
        // left to a delayed leave some homeservers do not have.
        let Some((event_type, state_key)) = self.held.lock().unwrap().take() else {
            return;
        };
        if replaced || !can_spawn() {
            return;
        }
        let room = self.room.clone();
        spawn(async move {
            if let Err(error) = room
                .send_state_event_raw(&event_type, &state_key, json!({}))
                .await
            {
                tracing::warn!(room = %room.room_id(), %error, "could not leave a call its widget left behind");
            }
        });
    }
}

/// The size of the avatars a call shows, and the most an avatar may weigh.
const AVATAR_SIZE: u32 = 400;
const AVATAR_MAX_BYTES: usize = 2 * 1024 * 1024;

/// How long a `.well-known` lookup may take.
const WELL_KNOWN_PATIENCE: std::time::Duration = std::time::Duration::from_secs(10);
/// How long a call's start waits for the room's member list.
const MEMBERS_PATIENCE: std::time::Duration = std::time::Duration::from_secs(5);

/// The widget actions answered here.
const GET_RTC_TRANSPORTS: &str = "org.matrix.msc4515.get_rtc_transports";
const DOWNLOAD_FILE: &str = "org.matrix.msc4039.download_file";
const LIVEKIT_GET_TOKEN: &str = "org.matrix.msc4533.rtc_livekit_get_token";
const LIVEKIT_DELEGATE_LEAVE: &str = "org.matrix.msc4533.rtc_livekit_delegate_delayed_leave";

impl Active {
    /// The `call` stream: runs the widget driver in a room until the stream
    /// is closed.
    pub(super) async fn call_stream(&self, params: CallParams, emitter: &Emitter) -> Result<()> {
        let room = self.room(&params.room_id)?;
        if room.state() != matrix_sdk::RoomState::Joined {
            return Err(BackendError::bad_request(
                "a call needs a room the account is in",
            ));
        }
        let settings = WidgetSettings::new(params.widget_id.clone(), true, &params.url)
            .map_err(|e| BackendError::bad_request(format!("the widget's address: {e}")))?;
        let conn = emitter.connection();

        // Taken before anything is waited for, so that two connections that
        // start at once cannot both get it.
        let id = format!("call-{}", self.calls.next.fetch_add(1, Ordering::Relaxed));
        let (answers, mut answered) = mpsc::unbounded_channel();
        let (driver, handle) = WidgetDriver::new(settings);
        let handle = Arc::new(handle);
        let held: Held = Arc::default();
        let ready = Arc::new(tokio::sync::Notify::new());
        {
            let mut current = self.calls.current.lock().unwrap();
            if let Some(running) = current.as_ref() {
                // Another connection's call goes on; a call of this one, or
                // of one that is gone, gives way to the new one.
                let theirs = running.conn.upgrade();
                if theirs.is_some_and(|theirs| !Arc::ptr_eq(&theirs, &conn) && !theirs.is_closed())
                {
                    return Err(BackendError::new(
                        ErrorCode::Conflict,
                        "the account is in a call in another window",
                    ));
                }
            }
            let provider = Provider {
                user_id: self.user_id.to_string(),
                device_id: self
                    .client
                    .device_id()
                    .map(ToString::to_string)
                    .unwrap_or_default(),
            };
            let run_room = room.clone();
            let started = ready.clone();
            let task = spawn(async move {
                // The driver starts once the room is ready for it.
                started.notified().await;
                let _ = driver.run(run_room, provider).await;
            });
            *current = Some(Running {
                id: id.clone(),
                room_id: room.room_id().to_owned(),
                conn: Arc::downgrade(&conn),
                driver: handle.clone(),
                answers,
                held: held.clone(),
                task,
            });
        }
        let _ending = Ending {
            current: self.calls.current.clone(),
            id: id.clone(),
            room: room.clone(),
            held,
        };

        // Element Call takes the room's members and call memberships from
        // what is stored. A subscribed room keeps them current, and it gets
        // the room's full member list once, since Element Call leaves out
        // the call members it has no membership for. Held for the call.
        let _timeline = self
            .timeline(
                &params.room_id,
                &dirac_protocol::timeline::Focus::Live,
                None,
            )
            .await?;
        if !room.are_members_synced() {
            let fetching = room.clone();
            let fetch = spawn(async move {
                if let Err(error) = fetching.sync_members().await {
                    tracing::warn!(room = %fetching.room_id(), %error, "could not fetch the member list for a call");
                }
            });
            // A large room on a slow homeserver: the call starts without
            // waiting longer, and the list comes in meanwhile.
            let _ = matrix_sdk::timeout::timeout(fetch, MEMBERS_PATIENCE).await;
        }
        ready.notify_one();
        emitter.snap(&CallUpdate::Started {
            call_id: id.clone(),
        });

        loop {
            let message = {
                let from_driver = std::pin::pin!(handle.recv());
                let from_here = std::pin::pin!(answered.recv());
                match select(from_driver, from_here).await {
                    Either::Left((message, _)) => message,
                    Either::Right((message, _)) => message,
                }
            };
            let Some(message) = message else {
                return Err(BackendError::internal("the call's widget driver stopped"));
            };
            emitter.snap(&CallUpdate::ToWidget { message });
        }
    }

    /// `call.fromWidget`.
    pub(super) async fn call_from_widget(self: &Arc<Self>, params: FromWidgetParams) -> Result<()> {
        let (driver, answers, room_id, held) = {
            let current = self.calls.current.lock().unwrap();
            match current.as_ref() {
                Some(running) if running.id == params.call_id => (
                    running.driver.clone(),
                    running.answers.clone(),
                    running.room_id.clone(),
                    running.held.clone(),
                ),
                _ => return Err(BackendError::not_found("the call is over")),
            }
        };
        let request = serde_json::from_str::<Value>(&params.message)
            .ok()
            // Every `fromWidget` message is a request to the driver, as it
            // reads them: the checks below see all it would serve.
            .filter(|message| message.get("api").and_then(Value::as_str) == Some("fromWidget"));
        if let Some(change) = request.as_ref().and_then(membership_change) {
            *held.lock().unwrap() = change;
        }
        let action = request
            .as_ref()
            .and_then(|r| r.get("action"))
            .and_then(Value::as_str);
        match (action, request.clone()) {
            (Some(GET_RTC_TRANSPORTS), Some(request)) => {
                let active = self.clone();
                spawn(async move {
                    let response = match active.rtc_transports().await {
                        Ok(found) if !found.transports.is_empty() => {
                            json!({ "rtc_transports": found.transports })
                        }
                        Ok(_) => error_response("the homeserver offers no RTC transport"),
                        Err(error) => error_response(&error.message),
                    };
                    let _ = answers.send(answer(request, response));
                });
            }
            (Some(DOWNLOAD_FILE), Some(request)) => {
                let active = self.clone();
                spawn(async move {
                    let uri = request
                        .pointer("/data/content_uri")
                        .and_then(Value::as_str)
                        .map(OwnedMxcUri::from);
                    let response = match uri {
                        Some(uri) => match active.avatar(uri).await {
                            Ok(file) => json!({ "file": file }),
                            Err(error) => error_response(&error.message),
                        },
                        None => error_response("no content_uri"),
                    };
                    let _ = answers.send(answer(request, response));
                });
            }
            (Some(LIVEKIT_GET_TOKEN | LIVEKIT_DELEGATE_LEAVE), Some(request))
                if request.pointer("/data/room_id").and_then(Value::as_str)
                    != Some(room_id.as_str()) =>
            {
                let _ = answers.send(answer(
                    request,
                    error_response("the call is in another room"),
                ));
            }
            _ => {
                if !driver.send(params.message) {
                    return Err(BackendError::not_found("the call is over"));
                }
            }
        }
        Ok(())
    }

    /// `call.transports`: the homeserver's RTC transports (MSC4143), or the
    /// `.well-known` ones when the homeserver has no LiveKit transport, or
    /// fails to say.
    pub(crate) async fn rtc_transports(&self) -> Result<RtcTransports> {
        let mut asked = self
            .send_raw(Method::GET, "/_matrix/client/v1/rtc/transports", None, None)
            .await;
        if asked.as_ref().is_err_and(not_implemented) {
            asked = self
                .send_raw(
                    Method::GET,
                    "/_matrix/client/unstable/org.matrix.msc4143/rtc/transports",
                    None,
                    None,
                )
                .await;
        }
        let from_homeserver = listed(&asked);
        if let Some(transports) = &from_homeserver
            && transports.iter().any(is_livekit)
        {
            return Ok(RtcTransports {
                transports: transports.clone(),
                livekit: true,
            });
        }
        combine(from_homeserver, asked, usable(self.well_known_foci().await))
    }

    /// The RTC foci the account's `.well-known` names: on its server name's
    /// host first, then on the homeserver's.
    async fn well_known_foci(&self) -> Vec<Value> {
        let homeserver = self.client.homeserver();
        // The client's `.well-known` is on the server name's host, without
        // the port a server name may carry.
        let mut bases = vec![format!(
            "{}://{}",
            homeserver.scheme(),
            self.user_id.server_name().host()
        )];
        bases.push(homeserver.as_str().trim_end_matches('/').to_owned());
        for base in bases {
            let url = format!("{base}/.well-known/matrix/client");
            let asked = self.client.http_client().raw().get(&url).send();
            let Ok(Ok(response)) = matrix_sdk::timeout::timeout(asked, WELL_KNOWN_PATIENCE).await
            else {
                continue;
            };
            if !response.status().is_success() {
                continue;
            }
            let Ok(bytes) = response.bytes().await else {
                continue;
            };
            let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
                continue;
            };
            let foci: Vec<Value> = ["org.matrix.msc4143.rtc_foci", "m.rtc_foci"]
                .iter()
                .filter_map(|key| body.get(*key).and_then(Value::as_array))
                .flatten()
                .cloned()
                .collect();
            if !foci.is_empty() {
                return foci;
            }
        }
        Vec::new()
    }

    /// An avatar for the call, as a 400-pixel thumbnail, in base64: only a
    /// PNG, JPEG, GIF or WebP picture of 2 MiB at most.
    async fn avatar(&self, uri: OwnedMxcUri) -> Result<String> {
        let request = MediaRequestParameters {
            source: MediaSource::Plain(uri),
            format: MediaFormat::Thumbnail(MediaThumbnailSettings::new(
                UInt::from(AVATAR_SIZE),
                UInt::from(AVATAR_SIZE),
            )),
        };
        let data = self
            .client
            .media()
            .get_media_content(&request, true)
            .await
            .context("fetching an avatar")?;
        checked_avatar(&data)?;
        Ok(Base64::<Standard>::new(data).encode())
    }
}

/// Refuses anything but a raster picture of a size an avatar can have.
fn checked_avatar(data: &[u8]) -> Result<()> {
    if data.len() > AVATAR_MAX_BYTES {
        return Err(BackendError::bad_request("the avatar is too large"));
    }
    let raster = data.starts_with(b"\x89PNG\r\n\x1a\n")
        || data.starts_with(&[0xff, 0xd8, 0xff])
        || data.starts_with(b"GIF87a")
        || data.starts_with(b"GIF89a")
        || (data.len() >= 12 && &data[..4] == b"RIFF" && &data[8..12] == b"WEBP");
    if !raster {
        return Err(BackendError::bad_request("the avatar is not a picture"));
    }
    Ok(())
}

/// Whether a homeserver's answer means it has no such endpoint.
/// The usable transports the homeserver listed, if it answered.
fn listed(asked: &Result<Value>) -> Option<Vec<Value>> {
    asked.as_ref().ok().map(|body| {
        usable(
            body.get("rtc_transports")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default(),
        )
    })
}

/// The transports to offer when the homeserver lists no LiveKit transport
/// or failed to answer: its own first, then those of `.well-known`.
fn combine(
    from_homeserver: Option<Vec<Value>>,
    asked: Result<Value>,
    from_well_known: Vec<Value>,
) -> Result<RtcTransports> {
    match (from_homeserver, asked) {
        (Some(mut transports), _) => {
            // `.well-known` adds the LiveKit transport they lack.
            transports.extend(from_well_known);
            let livekit = transports.iter().any(is_livekit);
            Ok(RtcTransports {
                transports,
                livekit,
            })
        }
        (None, _) if !from_well_known.is_empty() => Ok(RtcTransports {
            livekit: from_well_known.iter().any(is_livekit),
            transports: from_well_known,
        }),
        (None, Err(error)) if not_implemented(&error) => Ok(RtcTransports::default()),
        (None, Err(error)) => Err(error),
        (None, Ok(_)) => Ok(RtcTransports::default()),
    }
}

fn not_implemented(error: &BackendError) -> bool {
    error.matrix.as_ref().is_some_and(|matrix| {
        matches!(matrix.status, 404 | 405 | 501) || matrix.errcode == "M_UNRECOGNIZED"
    })
}

/// Whether a transport is LiveKit's, in a shape Element Call can use: a JWT
/// service, an SFU address (MSC4195), or both.
fn is_livekit(transport: &Value) -> bool {
    let kind = transport.get("type").and_then(Value::as_str);
    let text = |key: &str| {
        transport
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
    };
    matches!(kind, Some("livekit" | "m.livekit")) && (text("livekit_service_url") || text("url"))
}

/// The transports as they were written, without the malformed LiveKit ones:
/// a broken first entry would otherwise be the one Element Call picks. A
/// `.well-known` focus without a type but with a JWT service is LiveKit's.
fn usable(transports: Vec<Value>) -> Vec<Value> {
    transports
        .into_iter()
        .filter_map(|mut transport| {
            let object = transport.as_object_mut()?;
            if !object.contains_key("type") && object.contains_key("livekit_service_url") {
                object.insert("type".to_owned(), Value::from("livekit"));
            }
            let kind = object.get("type").and_then(Value::as_str)?;
            if matches!(kind, "livekit" | "m.livekit") && !is_livekit(&transport) {
                return None;
            }
            Some(transport)
        })
        .collect()
}

/// The widget's request with the answer to it, as the widget API wants it.
fn answer(mut request: Value, response: Value) -> String {
    if let Some(object) = request.as_object_mut() {
        object.insert("response".to_owned(), response);
    }
    request.to_string()
}

fn error_response(message: &str) -> Value {
    json!({ "error": { "message": message } })
}

/// Grants Element Call what it asks for within a fixed list, scoped to the
/// account's own user and device.
struct Provider {
    user_id: String,
    device_id: String,
}

impl Provider {
    /// Every capability string a call may have, as the SDK writes them.
    fn allowed(&self) -> Vec<String> {
        let state = |kind: &str| StateEventType::from(kind).to_string();
        let message = |kind: &str| MessageLikeEventType::from(kind).to_string();
        let to_device = |kind: &str| ToDeviceEventType::from(kind).to_string();
        let (user, device) = (&self.user_id, &self.device_id);

        let mut allowed: Vec<String> = [
            "io.element.requires_client",
            "org.matrix.msc4157.send.delayed_event",
            "org.matrix.msc4157.update_delayed_event",
            "org.matrix.msc4039.download_file",
            "org.matrix.msc4515.rtc_transports",
            "org.matrix.msc4533.rtc_livekit_get_token",
            "org.matrix.msc4533.rtc_livekit_delegate_delayed_leave",
        ]
        .map(str::to_owned)
        .into();

        // Reading the room's state that a call needs.
        for kind in [
            "m.room.create",
            "m.room.name",
            "m.room.member",
            "m.room.encryption",
            "org.matrix.msc3401.call.member",
        ] {
            allowed.push(format!(
                "org.matrix.msc2762.receive.state_event:{}",
                state(kind)
            ));
        }
        // Writing the account's own call memberships, and no one else's.
        let member = state("org.matrix.msc3401.call.member");
        for key in [
            user.clone(),
            format!("_{user}_{device}_m.call"),
            format!("{user}_{device}_m.call"),
            format!("_{user}_{device}"),
            format!("{user}_{device}"),
        ] {
            allowed.push(format!(
                "org.matrix.msc2762.send.state_event:{member}#{key}"
            ));
        }
        // Ringing, which is only sent.
        for kind in [
            "org.matrix.msc4075.call.notify",
            "org.matrix.msc4075.rtc.notification",
        ] {
            allowed.push(format!("org.matrix.msc2762.send.event:{}", message(kind)));
        }
        // Room events a call sends and reads.
        for kind in [
            "org.matrix.rageshake_request",
            "io.element.call.encryption_keys",
            "m.reaction",
            "m.room.redaction",
            "io.element.call.reaction",
            "org.matrix.msc4310.rtc.decline",
            "org.matrix.msc4143.rtc.member",
        ] {
            allowed.push(format!("org.matrix.msc2762.send.event:{}", message(kind)));
            allowed.push(format!(
                "org.matrix.msc2762.receive.event:{}",
                message(kind)
            ));
        }
        // To-device messages: the call's encryption keys, and the legacy
        // call signaling Element Call still asks for.
        for kind in [
            "io.element.call.encryption_keys",
            "m.rtc.encryption_key",
            "m.call.invite",
            "m.call.candidates",
            "m.call.answer",
            "m.call.hangup",
            "m.call.reject",
            "m.call.select_answer",
            "m.call.negotiate",
            "m.call.sdp_stream_metadata_changed",
            "org.matrix.call.sdp_stream_metadata_changed",
            "m.call.replaces",
        ] {
            allowed.push(format!(
                "org.matrix.msc3819.send.to_device:{}",
                to_device(kind)
            ));
            allowed.push(format!(
                "org.matrix.msc3819.receive.to_device:{}",
                to_device(kind)
            ));
        }
        allowed
    }

    fn grant(&self, requested: Capabilities) -> Capabilities {
        let allowed = self.allowed();
        let requested = serde_json::to_value(&requested).unwrap_or(Value::Array(Vec::new()));
        let granted: Vec<Value> = requested
            .as_array()
            .into_iter()
            .flatten()
            .filter(|capability| {
                capability
                    .as_str()
                    .is_some_and(|c| allowed.iter().any(|a| a == c))
            })
            .cloned()
            .collect();
        serde_json::from_value(Value::Array(granted)).unwrap_or_default()
    }
}

impl CapabilitiesProvider for Provider {
    async fn acquire_capabilities(&self, requested: Capabilities) -> Capabilities {
        self.grant(requested)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn failed(status: u16) -> BackendError {
        let mut error = BackendError::internal("the homeserver failed");
        error.matrix = Some(dirac_protocol::MatrixErrorInfo {
            errcode: "M_UNKNOWN".to_owned(),
            status,
            retry_after_ms: None,
        });
        error
    }

    fn offered(asked: Result<Value>, well_known: Vec<Value>) -> Result<RtcTransports> {
        combine(listed(&asked), asked, usable(well_known))
    }

    #[test]
    fn a_failing_endpoint_falls_back_to_well_known() {
        let livekit =
            json!({ "type": "livekit", "livekit_service_url": "https://jwt.example.org" });
        let found = offered(Err(failed(500)), vec![livekit.clone()]).unwrap();
        assert_eq!(found.transports, [livekit]);
        assert!(found.livekit);
    }

    #[test]
    fn an_endpoint_without_livekit_is_merged_with_well_known_after_its_own() {
        let other = json!({ "type": "other" });
        let livekit =
            json!({ "type": "livekit", "livekit_service_url": "https://jwt.example.org" });
        let found = offered(
            Ok(json!({ "rtc_transports": [other.clone()] })),
            vec![livekit.clone()],
        )
        .unwrap();
        assert_eq!(found.transports, [other, livekit]);
        assert!(found.livekit);
    }

    #[test]
    fn a_missing_endpoint_without_well_known_offers_nothing_and_a_failing_one_fails() {
        let found = offered(Err(failed(404)), Vec::new()).unwrap();
        assert!(found.transports.is_empty() && !found.livekit);
        assert!(offered(Err(failed(502)), Vec::new()).is_err());
    }

    #[test]
    fn a_broken_livekit_entry_is_left_out() {
        let broken = json!({ "type": "livekit" });
        let found = offered(Ok(json!({ "rtc_transports": [broken] })), Vec::new()).unwrap();
        assert!(found.transports.is_empty() && !found.livekit);
    }

    #[test]
    fn a_membership_held_and_given_up_now_counts_and_a_delayed_one_does_not() {
        let send =
            |data: Value| json!({ "api": "fromWidget", "action": "send_event", "data": data });
        let key = "_@alice:example.org_ALICEDEVICE_m.call";
        let member = "org.matrix.msc3401.call.member";
        assert_eq!(
            membership_change(&send(
                json!({ "type": member, "state_key": key, "content": { "application": "m.call" } })
            )),
            Some(Some((member.to_owned(), key.to_owned())))
        );
        assert_eq!(
            membership_change(&send(
                json!({ "type": member, "state_key": key, "content": {} })
            )),
            Some(None)
        );
        assert_eq!(
            membership_change(&send(
                json!({ "type": member, "state_key": key, "content": {}, "delay": 8000 })
            )),
            None
        );
        assert_eq!(
            membership_change(&send(
                json!({ "type": "m.room.message", "content": { "body": "hi" } })
            )),
            None
        );
    }

    fn provider() -> Provider {
        Provider {
            user_id: "@alice:example.org".to_owned(),
            device_id: "ALICEDEVICE".to_owned(),
        }
    }

    fn granted(requested: &[&str]) -> Vec<String> {
        let requested: Capabilities = serde_json::from_value(json!(requested)).unwrap();
        let granted = provider().grant(requested);
        serde_json::from_value(serde_json::to_value(&granted).unwrap()).unwrap()
    }

    #[test]
    fn a_call_may_write_its_own_membership_and_no_one_elses() {
        let own = "org.matrix.msc2762.send.state_event:org.matrix.msc3401.call.member#_@alice:example.org_ALICEDEVICE_m.call";
        let other = "org.matrix.msc2762.send.state_event:org.matrix.msc3401.call.member#_@bob:example.org_BOBDEVICE_m.call";
        let any = "org.matrix.msc2762.send.state_event:org.matrix.msc3401.call.member";
        let name = "org.matrix.msc2762.send.state_event:m.room.name";
        assert_eq!(granted(&[own, other, any, name]), vec![own.to_owned()]);
    }

    #[test]
    fn what_element_call_asks_for_is_granted_except_sticky_events() {
        let asked = [
            "io.element.requires_client",
            "org.matrix.msc4157.send.delayed_event",
            "org.matrix.msc4157.update_delayed_event",
            "org.matrix.msc4039.download_file",
            "org.matrix.msc4515.rtc_transports",
            "org.matrix.msc4533.rtc_livekit_get_token",
            "org.matrix.msc4533.rtc_livekit_delegate_delayed_leave",
            "org.matrix.msc2762.receive.state_event:org.matrix.msc3401.call.member",
            "org.matrix.msc2762.receive.state_event:m.room.member",
            "org.matrix.msc2762.send.event:org.matrix.msc4075.rtc.notification",
            "org.matrix.msc2762.send.event:org.matrix.msc4075.call.notify",
            "org.matrix.msc2762.send.event:io.element.call.encryption_keys",
            "org.matrix.msc2762.receive.event:org.matrix.msc4310.rtc.decline",
            "org.matrix.msc3819.send.to_device:io.element.call.encryption_keys",
            "org.matrix.msc3819.receive.to_device:io.element.call.encryption_keys",
        ];
        let mut granted = granted(&asked);
        granted.sort();
        let mut expected: Vec<String> = asked.iter().map(|s| (*s).to_owned()).collect();
        expected.sort();
        assert_eq!(granted, expected);
        let sticky = granted_sticky();
        assert!(sticky.is_empty(), "{sticky:?}");
    }

    fn granted_sticky() -> Vec<String> {
        granted(&[
            "org.matrix.msc4407.send.sticky_event",
            "org.matrix.msc4407.receive.sticky_event",
            "m.always_on_screen",
            "org.matrix.msc2762.timeline:!room:example.org",
        ])
    }

    #[test]
    fn a_broken_livekit_transport_is_left_out() {
        let transports = usable(vec![
            json!({ "type": "livekit" }),
            json!({ "livekit_service_url": "https://jwt.example.org" }),
            json!({ "type": "m.livekit", "url": "wss://sfu.example.org", "server_name": "example.org" }),
            json!({ "type": "other", "anything": 1 }),
        ]);
        assert_eq!(
            transports,
            vec![
                json!({ "type": "livekit", "livekit_service_url": "https://jwt.example.org" }),
                json!({ "type": "m.livekit", "url": "wss://sfu.example.org", "server_name": "example.org" }),
                json!({ "type": "other", "anything": 1 }),
            ]
        );
        assert!(is_livekit(&transports[1]));
        assert!(!is_livekit(&transports[2]));
    }

    #[test]
    fn only_raster_pictures_are_avatars() {
        assert!(checked_avatar(b"\x89PNG\r\n\x1a\n....").is_ok());
        assert!(checked_avatar(&[0xff, 0xd8, 0xff, 0xe0]).is_ok());
        assert!(checked_avatar(b"RIFF\0\0\0\0WEBPVP8 ").is_ok());
        assert!(checked_avatar(b"<svg xmlns='http://www.w3.org/2000/svg'/>").is_err());
        assert!(checked_avatar(b"<html><script>alert(1)</script>").is_err());
        let mut large = b"\x89PNG\r\n\x1a\n".to_vec();
        large.resize(AVATAR_MAX_BYTES + 1, 0);
        assert!(checked_avatar(&large).is_err());
    }

    #[test]
    fn an_answer_carries_the_request() {
        let request = json!({ "api": "fromWidget", "action": "x", "requestId": "1", "widgetId": "w", "data": {} });
        let answered: Value = serde_json::from_str(&answer(request, json!({ "a": 1 }))).unwrap();
        assert_eq!(answered["requestId"], "1");
        assert_eq!(answered["response"], json!({ "a": 1 }));
    }
}
