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

use std::{
    borrow::Cow,
    sync::{Arc, Mutex, Weak},
};

use dirac_protocol::{
    BackendError, ErrorCode,
    calls::{
        CallParams, CallUpdate, FromWidgetParams, OldCallServer, OldCallServers, RtcTransports,
    },
};
use futures_util::{
    StreamExt,
    future::{Either, select},
};
use matrix_sdk::{
    executor::{JoinHandle, spawn},
    reqwest::{self, Method},
    ruma::{
        MxcUri, OwnedDeviceId, OwnedMxcUri, OwnedRoomId, OwnedUserId, UInt,
        api::{
            Metadata, OutgoingRequestExt,
            auth_scheme::SendAccessToken,
            client::{
                authenticated_media::get_content_thumbnail,
                media::get_content_thumbnail as legacy_thumbnail,
            },
        },
        events::{MessageLikeEventType, StateEventType, ToDeviceEventType},
        serde::{Base64, base64::Standard},
    },
    widget::{
        Capabilities, CapabilitiesProvider, WidgetDriver, WidgetDriverHandle, WidgetSettings,
    },
};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::{
    Active, call_members,
    call_scope::{self, Scope},
    membership::{self, MEMBERSHIP, Owner},
};
use crate::{
    conn::{Connection, Emitter},
    error::{Context, Result},
};

/// The call this account runs, if any.
#[derive(Default)]
pub(crate) struct Calls {
    current: Arc<Mutex<Option<Running>>>,
    /// What each call server was found to answer, with when it was asked
    /// (`old_call_servers`).
    servers: Mutex<std::collections::HashMap<String, (u64, Option<bool>)>>,
}

/// A new call's identifier: random, so that no page can name a call it was
/// not told of, in this run of the backend or the next.
fn new_call_id() -> String {
    format!("call-{}", crate::util::random_id())
}

/// Whether `asking` is the connection that hosts a call, the one its
/// widget's messages may come from.
fn hosted_by(host: &Weak<Connection>, asking: &Arc<Connection>) -> bool {
    host.upgrade()
        .is_some_and(|host| Arc::ptr_eq(&host, asking))
}

struct Running {
    id: String,
    room_id: OwnedRoomId,
    /// The connection that hosts the widget.
    conn: Weak<Connection>,
    driver: Arc<WidgetDriverHandle>,
    /// Answers given here, for the widget.
    answers: mpsc::UnboundedSender<String>,
    /// What the call did that its later requests may refer to.
    scope: Arc<Mutex<Scope>>,
    /// The widget's requests answered here.
    work: Arc<Work>,
    task: JoinHandle<()>,
}

/// The widget's requests a call answers itself (transports, avatars): at
/// most [`WORK_AT_ONCE`] run at once and [`WORK_WAITING`] more wait, and
/// those still going end with the call.
struct Work {
    at_once: Arc<tokio::sync::Semaphore>,
    tasks: Mutex<WorkTasks>,
}

#[derive(Default)]
struct WorkTasks {
    next: u64,
    going: std::collections::HashMap<u64, futures_util::future::AbortHandle>,
    ended: bool,
}

const WORK_AT_ONCE: usize = 4;
const WORK_WAITING: usize = 32;

impl Work {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            at_once: Arc::new(tokio::sync::Semaphore::new(WORK_AT_ONCE)),
            tasks: Mutex::default(),
        })
    }

    /// Runs `job` when its turn comes; `false` when too many wait already
    /// or the call is over.
    fn run(
        self: &Arc<Self>,
        job: impl std::future::Future<Output = ()> + matrix_sdk::SendOutsideWasm + 'static,
    ) -> bool {
        let (abort, registration) = futures_util::future::AbortHandle::new_pair();
        let id = {
            let mut tasks = self.tasks.lock().unwrap();
            if tasks.ended || tasks.going.len() >= WORK_AT_ONCE + WORK_WAITING {
                return false;
            }
            let id = tasks.next;
            tasks.next += 1;
            tasks.going.insert(id, abort);
            id
        };
        let work = self.clone();
        let at_once = self.at_once.clone();
        spawn(async move {
            let turn = async move {
                let Ok(_permit) = at_once.acquire_owned().await else {
                    return;
                };
                job.await;
            };
            let _ = futures_util::future::Abortable::new(turn, registration).await;
            work.tasks.lock().unwrap().going.remove(&id);
        });
        true
    }

    /// Ends what is going, and refuses anything more.
    fn end(&self) {
        let mut tasks = self.tasks.lock().unwrap();
        tasks.ended = true;
        for (_, abort) in tasks.going.drain() {
            abort.abort();
        }
    }
}

impl Calls {
    /// Ends the call, whichever connection runs it: its stream ends.
    pub(crate) fn end(&self) {
        let running = self.current.lock().unwrap().take();
        drop(running);
    }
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
        self.work.end();
    }
}

/// Ends the call it names when the stream that runs it goes, however it
/// goes: closed, ended, or its connection lost.
struct Ending {
    current: Arc<Mutex<Option<Running>>>,
    id: String,
    active: Weak<Active>,
    /// The room's membership, once the call has it.
    owner: Option<Owner>,
}

impl Drop for Ending {
    fn drop(&mut self) {
        {
            let mut current = self.current.lock().unwrap();
            if current
                .as_ref()
                .is_some_and(|running| running.id == self.id)
            {
                current.take();
            }
        }
        // Whatever the widget did or asked for, the device's membership is
        // left if the homeserver still has it: the widget may have gone
        // without leaving (its tab closed while another kept the backend),
        // or its leave may not have reached the homeserver. A backend that
        // stops leaves it at its next start instead.
        let Some(owner) = self.owner.take() else {
            return;
        };
        if !can_spawn() {
            return;
        }
        if let Some(active) = self.active.upgrade() {
            active.leave_in_background(owner);
        }
    }
}

/// The size of the avatars a call shows, and the most an avatar may weigh.
const AVATAR_SIZE: u32 = 400;
const AVATAR_MAX_BYTES: usize = 2 * 1024 * 1024;

/// How long a `.well-known` lookup may take to answer, and then to send its
/// document.
const WELL_KNOWN_PATIENCE: std::time::Duration = std::time::Duration::from_secs(10);
/// The most a `.well-known` document may weigh.
const WELL_KNOWN_MAX_BYTES: usize = 64 * 1024;
/// How long a call's start waits for the room's member list.
const MEMBERS_PATIENCE: std::time::Duration = std::time::Duration::from_secs(5);

/// How long what a call server answers is remembered, in milliseconds.
const SERVER_REMEMBERED_MS: u64 = 600_000;
/// The most call servers one look at a room's call asks.
const SERVERS_ASKED: usize = 8;
/// How long a call server may take to answer.
const SERVER_PATIENCE: std::time::Duration = std::time::Duration::from_secs(5);

/// Whether a call server takes only the token requests of older versions
/// of Element Call, from the HTTP status it answered `/get_token` and
/// `/sfu/get` with (none when it did not answer, or its answer could not be
/// read). Any answer but "no such endpoint" means it has the endpoint.
fn only_older_endpoint(get_token: Option<u16>, sfu_get: Option<u16>) -> Option<bool> {
    // An endpoint is there when the server answers it as one: a success, or
    // a refusal of the request (which has no token); missing when it says it
    // has no such thing. A server error, or no answer, says neither.
    let there = |status: Option<u16>| match status {
        Some(404 | 405) => Some(false),
        Some(status) if (200..500).contains(&status) => Some(true),
        _ => None,
    };
    match (there(get_token), there(sfu_get)) {
        (Some(true), _) => Some(false),
        (Some(false), Some(true)) => Some(true),
        _ => None,
    }
}

/// Whether a call server's address is one on the internet, which the native
/// app may ask without reaching into the network it runs in: HTTPS, at a
/// name or a public address.
fn reachable_publicly(url: &url::Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    match url.host() {
        Some(url::Host::Domain(name)) => {
            let name = name.trim_end_matches('.').to_ascii_lowercase();
            name.contains('.') && name != "localhost" && !name.ends_with(".localhost")
        }
        Some(url::Host::Ipv4(ip)) => {
            !(ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_unspecified()
                || ip.is_broadcast()
                || ip.is_documentation()
                || ip.octets()[0] == 100 && (ip.octets()[1] & 0xc0) == 64)
        }
        Some(url::Host::Ipv6(ip)) => {
            !(ip.is_loopback()
                || ip.is_unspecified()
                || (ip.segments()[0] & 0xfe00) == 0xfc00
                || (ip.segments()[0] & 0xffc0) == 0xfe80
                || ip.to_ipv4_mapped().is_some())
        }
        None => false,
    }
}

/// Of the devices listed, those in the room's call now (`call_members`).
fn in_call_now(room: matrix_sdk::Room) -> matrix_sdk::widget::RecipientCheck {
    Arc::new(move |listed| {
        let room = room.clone();
        Box::pin(async move {
            let devices = call_scope::Room::of(&call_members::devices_in(&room).await).devices;
            listed
                .into_iter()
                .filter(|(user, device): &(OwnedUserId, OwnedDeviceId)| {
                    devices.contains(&(user.to_string(), device.to_string()))
                })
                .collect()
        })
    })
}

/// The widget's answer to `get_rtc_transports` from what the homeserver
/// offers now. That offer, nothing included, is all a token may be asked
/// from.
fn transports_answer(scope: &mut Scope, transports: &[Value], own: &str) -> Value {
    scope.offered(transports, own);
    if transports.is_empty() {
        error_response("the homeserver offers no RTC transport")
    } else {
        json!({ "rtc_transports": transports })
    }
}

/// The widget actions answered here.
pub(crate) const GET_RTC_TRANSPORTS: &str = "org.matrix.msc4515.get_rtc_transports";
pub(crate) const DOWNLOAD_FILE: &str = "org.matrix.msc4039.download_file";
pub(crate) const LIVEKIT_GET_TOKEN: &str = "org.matrix.msc4533.rtc_livekit_get_token";
pub(crate) const LIVEKIT_DELEGATE_LEAVE: &str =
    "org.matrix.msc4533.rtc_livekit_delegate_delayed_leave";
/// The answer to a request of the widget when too many wait.
const TOO_MANY: &str = "too many requests at once";
/// The request IDs of the to-device sends tried again here.
const RETRY: &str = "dirac-retry-";
/// When a to-device send is tried again for the devices it did not reach.
const RETRY_AFTER: [std::time::Duration; 3] = [
    std::time::Duration::from_secs(2),
    std::time::Duration::from_secs(5),
    std::time::Duration::from_secs(15),
];

impl Active {
    /// The `call` stream: runs the widget driver in a room until the stream
    /// is closed.
    pub(super) async fn call_stream(
        self: &Arc<Self>,
        params: CallParams,
        emitter: &Emitter,
    ) -> Result<()> {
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
        let id = new_call_id();
        let (answers, mut answered) = mpsc::unbounded_channel();
        let (driver, handle) = WidgetDriver::new(settings);
        // The call's keys go only to the devices in the call as the room
        // has it when they are sent, the SDK's own attempts included, and
        // never in the clear.
        let driver = driver.with_recipient_check(in_call_now(room.clone()));
        let handle = Arc::new(handle);
        let ready = Arc::new(tokio::sync::Notify::new());
        let scope: Arc<Mutex<Scope>> = Arc::default();
        let work = Work::new();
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
                own_key: self.own_call_key(&room).unwrap_or_default(),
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
                scope: scope.clone(),
                work,
                task,
            });
        }
        let mut ending = Ending {
            current: self.calls.current.clone(),
            id: id.clone(),
            active: Arc::downgrade(self),
            owner: None,
        };
        // The room's membership is this call's once the leave of a call that
        // ended there is done. What the call writes there is recorded as it
        // writes it.
        let owner = self.memberships.take(room.room_id()).await;
        ending.owner = Some(owner);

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
            let (message, from_driver) = {
                let from_driver = std::pin::pin!(handle.recv());
                let from_here = std::pin::pin!(answered.recv());
                match select(from_driver, from_here).await {
                    Either::Left((message, _)) => (message, true),
                    Either::Right((message, _)) => (message, false),
                }
            };
            let Some(message) = message else {
                return Err(BackendError::internal("the call's widget driver stopped"));
            };
            if self
                .passes(&room, &handle, &scope, &message, from_driver)
                .await
            {
                emitter.snap(&CallUpdate::ToWidget { message });
            }
        }
    }

    /// `call.fromWidget`.
    pub(super) async fn call_from_widget(
        self: &Arc<Self>,
        params: FromWidgetParams,
        asking: &Arc<Connection>,
    ) -> Result<()> {
        let (driver, answers, room_id, scope, work) = {
            let current = self.calls.current.lock().unwrap();
            match current.as_ref() {
                // Only the window whose stream runs the call speaks for its
                // widget; to any other the call does not exist.
                Some(running)
                    if running.id == params.call_id && hosted_by(&running.conn, asking) =>
                {
                    (
                        running.driver.clone(),
                        running.answers.clone(),
                        running.room_id.clone(),
                        running.scope.clone(),
                        running.work.clone(),
                    )
                }
                _ => return Err(BackendError::not_found("the call is over")),
            }
        };
        // What cannot be read here never reaches the driver, and what does
        // reach it is what was read, written anew: the checks below see all
        // the driver would serve.
        let message = widget_message(&params.message)
            .map_err(|reason| BackendError::bad_request(reason.to_owned()))?;
        // Every `fromWidget` message is a request to the driver; the others
        // answer the driver's own requests.
        let request = (message.get("api").and_then(Value::as_str) == Some("fromWidget"))
            .then(|| message.clone());
        if let Some(request) = &request
            && let Err(reason) = self.in_scope(&room_id, &scope, request).await
        {
            let _ = answers.send(answer(request.clone(), error_response(reason)));
            return Ok(());
        }
        // A membership is recorded before it goes out, so that it is left
        // whatever becomes of its answer.
        if let Some((key, content, _)) = request.as_ref().and_then(membership_written)
            && let Err(error) = self
                .memberships
                .record
                .writing(&room_id, &key, &content)
                .await
        {
            tracing::warn!(%error, "could not record a call membership");
            if let Some(request) = &request {
                let _ = answers.send(answer(
                    request.clone(),
                    error_response("the membership could not be recorded"),
                ));
            }
            return Ok(());
        }
        let action = request
            .as_ref()
            .and_then(|r| r.get("action"))
            .and_then(Value::as_str);
        match (action, request.clone()) {
            (Some(GET_RTC_TRANSPORTS), Some(request)) => {
                let active = self.clone();
                let refused = (answers.clone(), request.clone());
                let job = async move {
                    let response = match active.rtc_transports().await {
                        Ok(found) => transports_answer(
                            &mut scope.lock().unwrap(),
                            &found.transports,
                            active.user_id.as_str(),
                        ),
                        Err(error) => error_response(&error.message),
                    };
                    let _ = answers.send(answer(request, response));
                };
                if !work.run(job) {
                    let (answers, request) = refused;
                    let _ = answers.send(answer(request, error_response(TOO_MANY)));
                }
            }
            (Some(DOWNLOAD_FILE), Some(request)) => {
                let active = self.clone();
                let room_id = room_id.clone();
                let refused = (answers.clone(), request.clone());
                let job = async move {
                    let uri = request
                        .pointer("/data/content_uri")
                        .and_then(Value::as_str)
                        .map(OwnedMxcUri::from);
                    let response = match uri {
                        Some(uri) => match active.avatar(&room_id, uri).await {
                            Ok(file) => json!({ "file": file }),
                            Err(error) => error_response(&error.message),
                        },
                        None => error_response("no content_uri"),
                    };
                    let _ = answers.send(answer(request, response));
                };
                if !work.run(job) {
                    let (answers, request) = refused;
                    let _ = answers.send(answer(request, error_response(TOO_MANY)));
                }
            }
            _ => {
                if !driver.send(message.to_string()) {
                    return Err(BackendError::not_found("the call is over"));
                }
            }
        }
        Ok(())
    }

    /// Checks a widget request against what the call may do (`call_scope`).
    async fn in_scope(
        &self,
        room_id: &matrix_sdk::ruma::RoomId,
        scope: &Mutex<Scope>,
        request: &Value,
    ) -> std::result::Result<(), &'static str> {
        let device_id = self.device_id();
        let own_key = self
            .client
            .get_room(room_id)
            .and_then(|room| self.own_call_key(&room))
            .unwrap_or_default();
        let call = call_scope::Call {
            room_id: room_id.as_str(),
            user_id: self.user_id.as_str(),
            device_id: &device_id,
            own_key: &own_key,
        };
        let room = match Scope::needs(request) {
            call_scope::Needs::Nothing => call_scope::Room::default(),
            call_scope::Needs::Room => match self.client.get_room(room_id) {
                Some(room) => call_scope::Room::of(&call_members::devices_in(&room).await),
                None => call_scope::Room::default(),
            },
        };
        scope.lock().unwrap().check(&call, &room, request)?;
        // A membership is written, now or later, only over what this device
        // may replace: read from the homeserver right before.
        if Scope::writes_membership(request) {
            let held = membership::Homeserver::held(self, room_id, &own_key)
                .await
                .map_err(|_| "the membership under this device's key could not be read")?;
            if !membership::may_replace(held.as_ref(), self.user_id.as_str(), &device_id) {
                return Err("another device's membership is under this device's key");
            }
        }
        Ok(())
    }

    /// Whether a message for the widget reaches it: one of the driver's, or
    /// an answer made here. Takes in what the call did from the driver's
    /// answers, sends a key again to the devices it did not reach, and keeps
    /// to-device messages of other rooms and strangers from the widget.
    async fn passes(
        &self,
        room: &matrix_sdk::Room,
        driver: &Arc<WidgetDriverHandle>,
        scope: &Mutex<Scope>,
        message: &str,
        from_driver: bool,
    ) -> bool {
        // Nothing the widget cannot be checked for reaches it.
        let Ok(parsed) = serde_json::from_str::<Value>(message) else {
            return false;
        };
        scope.lock().unwrap().told(&parsed);
        if parsed.get("api").and_then(Value::as_str) == Some("fromWidget")
            && parsed.get("response").is_some()
        {
            scope.lock().unwrap().answered(&parsed);
            if let Some((key, content, Some(event_id))) = membership_written(&parsed)
                && let Err(error) = self
                    .memberships
                    .record
                    .wrote(room.room_id(), &key, &content, &event_id)
                    .await
            {
                tracing::warn!(%error, "could not record a call membership");
            }
            // A refusal made here is never tried again: only what the
            // driver could not deliver.
            if from_driver && let Some((mut again, wait)) = next_attempt(&parsed) {
                let driver = driver.clone();
                let room = room.clone();
                spawn(async move {
                    matrix_sdk::sleep::sleep(wait).await;
                    // Only to the devices still in the call: one that left
                    // meanwhile gets nothing more.
                    let devices = call_scope::Room::of(&call_members::devices_in(&room).await);
                    if call_scope::only_to(&mut again, &devices.devices) {
                        driver.send(again.to_string());
                    }
                });
            }
            // The answers to the sends tried again here are not the widget's.
            return attempt_of(&parsed).is_none();
        }
        if !call_scope::is_incoming_to_device(&parsed) {
            return true;
        }
        let devices = call_scope::Room::of(&call_members::devices_in(room).await);
        call_scope::incoming_allowed(&parsed, room.room_id().as_str(), &devices.devices)
    }

    /// `call.oldServers`: the devices in a room's call whose call server
    /// takes only the token requests of older versions of Element Call. The
    /// one the app carries asks only `/get_token`, from the call's frame, and
    /// gets no media from them; the call view says so.
    pub(crate) async fn old_call_servers(
        &self,
        call_id: &str,
        asking: &Arc<Connection>,
    ) -> Result<OldCallServers> {
        // Only the running call's, for the window that runs it: the servers
        // asked are those of the devices in that call.
        let room_id = {
            let current = self.calls.current.lock().unwrap();
            match current.as_ref() {
                Some(running) if running.id == call_id && hosted_by(&running.conn, asking) => {
                    running.room_id.clone()
                }
                _ => return Err(BackendError::not_found("the call is over")),
            }
        };
        let room = self.room(room_id.as_str())?;
        let own = (self.user_id.to_string(), self.device_id());
        let devices = call_members::devices_in(&room).await;
        let mut asked: Vec<(String, Option<bool>)> = Vec::new();
        let mut members = Vec::new();
        for device in devices {
            if (device.user_id.clone(), device.device_id.clone()) == own {
                continue;
            }
            // The device's own call server: the first transport it names.
            let Some((url, _)) = device.transports.first() else {
                continue;
            };
            let Ok(parsed) = url::Url::parse(url) else {
                continue;
            };
            if !reachable_publicly(&parsed) {
                continue;
            }
            let found = match asked.iter().find(|(u, _)| u == url) {
                Some((_, found)) => *found,
                None if asked.len() < SERVERS_ASKED => {
                    let found = self.server_answers(url).await;
                    asked.push((url.clone(), found));
                    found
                }
                None => None,
            };
            if found == Some(true) {
                members.push(OldCallServer {
                    user_id: device.user_id,
                    device_id: device.device_id,
                    host: parsed.host_str().unwrap_or_default().to_owned(),
                });
            }
        }
        Ok(OldCallServers { members })
    }

    /// What a call server answers ([`only_older_endpoint`]), remembered for
    /// a while.
    async fn server_answers(&self, url: &str) -> Option<bool> {
        let now: u64 = matrix_sdk::ruma::MilliSecondsSinceUnixEpoch::now()
            .get()
            .into();
        if let Some((at, found)) = self.calls.servers.lock().unwrap().get(url)
            && now.saturating_sub(*at) < SERVER_REMEMBERED_MS
        {
            return *found;
        }
        let base = url.trim_end_matches('/');
        let status = async |path: &str| {
            // An empty request: refused for its missing token by a server
            // that has the endpoint, and nothing is asked of it.
            let asked = self
                .client
                .http_client()
                .raw()
                .post(format!("{base}{path}"))
                .header("content-type", "application/json")
                .body("{}")
                .send();
            match matrix_sdk::timeout::timeout(asked, SERVER_PATIENCE).await {
                Ok(Ok(response)) => Some(response.status().as_u16()),
                _ => None,
            }
        };
        let get_token = status("/get_token").await;
        // The older endpoint is asked only of a server that says it lacks
        // the current one.
        let sfu_get = match get_token {
            Some(404 | 405) => status("/sfu/get").await,
            _ => None,
        };
        let found = only_older_endpoint(get_token, sfu_get);
        let mut servers = self.calls.servers.lock().unwrap();
        servers.retain(|_, (at, _)| now.saturating_sub(*at) < SERVER_REMEMBERED_MS);
        servers.insert(url.to_owned(), (now, found));
        found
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
            let Some(body) =
                well_known_document(response.bytes_stream(), WELL_KNOWN_PATIENCE).await
            else {
                continue;
            };
            let foci: Vec<Value> = ["org.matrix.msc4143.rtc_foci", "m.rtc_foci"]
                .iter()
                .filter_map(|key| body.get(*key).and_then(Value::as_array))
                .flatten()
                .cloned()
                .collect();
            if let Some(found) = with_livekit(foci) {
                return found;
            }
        }
        Vec::new()
    }

    /// An avatar for the call, as a 400-pixel thumbnail, in base64: only a
    /// PNG, JPEG, GIF or WebP picture of 2 MiB at most, of which no more is
    /// read.
    async fn avatar(&self, room_id: &matrix_sdk::ruma::RoomId, uri: OwnedMxcUri) -> Result<String> {
        // The only pictures a call shows are of the room and its members:
        // anything else is no avatar of the call's.
        let room = self.room(room_id.as_str())?;
        let members = room
            .members_no_sync(matrix_sdk::RoomMemberships::ACTIVE)
            .await
            .unwrap_or_default();
        let room_avatar = room.avatar_url();
        if !shown(
            &uri,
            room_avatar.as_deref(),
            members.iter().map(|member| member.avatar_url()),
        ) {
            return Err(BackendError::bad_request(
                "not the avatar of the room or of anyone in it",
            ));
        }
        let data = self.thumbnail(&uri).await?;
        checked_avatar(&data)?;
        Ok(Base64::<Standard>::new(data).encode())
    }

    /// The homeserver's 400-pixel thumbnail of `mxc`, refused as soon as it
    /// is longer than an avatar may be.
    async fn thumbnail(&self, mxc: &MxcUri) -> Result<Vec<u8>> {
        let versions = self
            .client
            .supported_versions()
            .await
            .context("asking the homeserver what it supports")?;
        let homeserver = self.client.homeserver().to_string();
        let size = UInt::from(AVATAR_SIZE);
        let bad = |e: &dyn std::fmt::Display| {
            BackendError::bad_request(format!("not a valid mxc address {mxc}: {e}"))
        };
        let http: matrix_sdk::ruma::exports::http::Request<Vec<u8>> =
            if get_content_thumbnail::v1::Request::PATH_BUILDER.is_supported(&versions) {
                let token = self
                    .client
                    .access_token()
                    .ok_or_else(|| BackendError::internal("no access token"))?;
                get_content_thumbnail::v1::Request::from_uri(mxc, size, size)
                    .map_err(|e| bad(&e))?
                    .try_into_http_request(
                        &homeserver,
                        SendAccessToken::Always(&token),
                        Cow::Borrowed(&versions),
                    )
                    .map_err(|e| bad(&e))?
            } else {
                #[allow(deprecated)]
                let request = legacy_thumbnail::v3::Request::from_url(mxc, size, size)
                    .map_err(|e| bad(&e))?;
                request
                    .try_into_http_request(
                        &homeserver,
                        SendAccessToken::None,
                        Cow::Borrowed(&versions),
                    )
                    .map_err(|e| bad(&e))?
            };
        let request = reqwest::Request::try_from(http.map(reqwest::Body::from))
            .map_err(|e| BackendError::internal(format!("making the request: {e}")))?;
        let response = self
            .client
            .http_client()
            .raw()
            .execute(request)
            .await
            .map_err(|e| BackendError::new(ErrorCode::Network, e.to_string()))?;
        let status = response.status();
        if !status.is_success() {
            return Err(BackendError::new(
                ErrorCode::Matrix,
                format!("the homeserver answered {status} for an avatar"),
            ));
        }
        if response
            .content_length()
            .is_some_and(|length| length > AVATAR_MAX_BYTES as u64)
        {
            return Err(too_large());
        }
        read_capped(response.bytes_stream(), AVATAR_MAX_BYTES).await
    }
}

/// Whether a call shows `uri`: the avatar of its room or of a member.
fn shown<'a>(
    uri: &MxcUri,
    room: Option<&MxcUri>,
    members: impl IntoIterator<Item = Option<&'a MxcUri>>,
) -> bool {
    room == Some(uri) || members.into_iter().any(|member| member == Some(uri))
}

fn too_large() -> BackendError {
    BackendError::bad_request("the avatar is too large")
}

/// The whole of `body`, refused as soon as it is longer than `cap`: no more
/// than that is ever held.
async fn read_capped<E: std::fmt::Display>(
    body: impl futures_util::Stream<Item = std::result::Result<impl AsRef<[u8]>, E>>,
    cap: usize,
) -> Result<Vec<u8>> {
    let mut body = std::pin::pin!(body);
    let mut read = Vec::new();
    while let Some(part) = body.next().await {
        let part = part.map_err(|e| BackendError::new(ErrorCode::Network, e.to_string()))?;
        let part = part.as_ref();
        if read.len() + part.len() > cap {
            return Err(too_large());
        }
        read.extend_from_slice(part);
    }
    Ok(read)
}

/// A `.well-known` document: what `body` holds, given up past
/// [`WELL_KNOWN_MAX_BYTES`] or once `patience` is over.
async fn well_known_document<E: std::fmt::Display>(
    body: impl futures_util::Stream<Item = std::result::Result<impl AsRef<[u8]>, E>>,
    patience: std::time::Duration,
) -> Option<Value> {
    let bytes = matrix_sdk::timeout::timeout(read_capped(body, WELL_KNOWN_MAX_BYTES), patience)
        .await
        .ok()?
        .ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Refuses anything but a raster picture of a size an avatar can have.
fn checked_avatar(data: &[u8]) -> Result<()> {
    if data.len() > AVATAR_MAX_BYTES {
        return Err(too_large());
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
/// service, an SFU address (MSC4195), or both, each it names a web address
/// Element Call can reach.
fn is_livekit(transport: &Value) -> bool {
    let kind = transport.get("type").and_then(Value::as_str);
    // None when the transport does not name it; whether it is good otherwise.
    let address = |key: &str, schemes: &[&str]| {
        let value = transport.get(key)?;
        Some(
            value
                .as_str()
                .and_then(|text| url::Url::parse(text).ok())
                .is_some_and(|url| schemes.contains(&url.scheme()) && url.host().is_some()),
        )
    };
    let service = address("livekit_service_url", &["https", "http"]);
    let sfu = address("url", &["https", "http", "wss", "ws"]);
    matches!(kind, Some("livekit" | "m.livekit"))
        && (service.is_some() || sfu.is_some())
        && service != Some(false)
        && sfu != Some(false)
}

/// One `.well-known` list of foci, when it has a LiveKit one Element Call can
/// use: a list without one gives way to the next place that may have one.
fn with_livekit(foci: Vec<Value>) -> Option<Vec<Value>> {
    let foci = usable(foci);
    foci.iter().any(is_livekit).then_some(foci)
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

/// A message of the widget as the checks read it: a request to the driver
/// (`fromWidget`), or the answer to one of its own (`toWidget` with a
/// response). Anything else is refused.
fn widget_message(raw: &str) -> std::result::Result<Value, &'static str> {
    let message: Value =
        serde_json::from_str(raw).map_err(|_| "not a message of the widget API")?;
    match message.get("api").and_then(Value::as_str) {
        Some("fromWidget") if message.get("action").is_some_and(Value::is_string) => Ok(message),
        Some("toWidget") if message.get("response").is_some() => Ok(message),
        _ => Err("not a message of the widget API"),
    }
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

/// Which attempt the answer of a send tried again here is to.
fn attempt_of(answer: &Value) -> Option<usize> {
    answer
        .get("requestId")
        .and_then(Value::as_str)?
        .strip_prefix(RETRY)?
        .split('-')
        .next()?
        .parse()
        .ok()
}

/// After the driver's answer to a key send, the send tried again and when:
/// for the devices it did not reach, or for all of them when it failed as a
/// whole, as long as attempts are left. The devices are narrowed to those
/// still in the call just before it goes (`call_scope::only_to`).
fn next_attempt(answer: &Value) -> Option<(Value, std::time::Duration)> {
    let tried = attempt_of(answer);
    let attempt = tried.map_or(0, |n| n + 1);
    let wait = *RETRY_AFTER.get(attempt)?;
    let mut again = call_scope::retry_for(answer)?;
    let request_id = answer
        .get("requestId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let original = match tried {
        Some(_) => request_id.splitn(4, '-').nth(3).unwrap_or_default(),
        None => request_id,
    };
    again["requestId"] = Value::from(format!("{RETRY}{attempt}-{original}"));
    Some((again, wait))
}

/// A membership a widget request writes, or the driver's answer says was
/// written: its key, its content, and the event the homeserver made of it.
/// Only one that is sent at once and is not the empty membership, which a
/// leave has no need to clear.
fn membership_written(message: &Value) -> Option<(String, Value, Option<String>)> {
    if message.get("action").and_then(Value::as_str) != Some("send_event") {
        return None;
    }
    let data = message.get("data")?;
    let written = data.get("type").and_then(Value::as_str) == Some(MEMBERSHIP)
        && data.get("delay").is_none()
        && data.get("parent_delay_id").is_none()
        && data
            .get("content")
            .and_then(Value::as_object)
            .is_some_and(|content| !content.is_empty());
    if !written {
        return None;
    }
    let key = data.get("state_key").and_then(Value::as_str)?.to_owned();
    let event_id = message
        .pointer("/response/event_id")
        .and_then(Value::as_str)
        .map(str::to_owned);
    Some((key, data["content"].clone(), event_id))
}

/// Grants Element Call what it asks for within a fixed list: of state, only
/// this device's own membership in the room's call.
struct Provider {
    own_key: String,
}

impl Provider {
    /// Every capability string a call may have, as the SDK writes them.
    fn allowed(&self) -> Vec<String> {
        let state = |kind: &str| StateEventType::from(kind).to_string();
        let message = |kind: &str| MessageLikeEventType::from(kind).to_string();
        let to_device = |kind: &str| ToDeviceEventType::from(kind).to_string();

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
        // Writing this device's membership in the room's call, under the one
        // key Element Call writes it under, and no one else's.
        allowed.push(format!(
            "org.matrix.msc2762.send.state_event:{}#{}",
            state(MEMBERSHIP),
            self.own_key
        ));
        // Ringing, which is only sent.
        for kind in [
            "org.matrix.msc4075.call.notify",
            "org.matrix.msc4075.rtc.notification",
        ] {
            allowed.push(format!("org.matrix.msc2762.send.event:{}", message(kind)));
        }
        // Room events a call sends and reads. Not its keys: Element Call
        // sends them only to the call's devices, and in the room they would
        // reach every member of it, in the call or not.
        for kind in [
            "org.matrix.rageshake_request",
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
        // To-device messages: the call's encryption keys. (Element Call also
        // asks for the legacy one-to-one call signaling, which a LiveKit
        // call never sends.)
        for kind in call_scope::TO_DEVICE_TYPES {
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

    #[tokio::test]
    async fn a_call_runs_few_requests_at_once_and_ends_them_with_it() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let work = Work::new();
        let started = Arc::new(AtomicUsize::new(0));
        let finished = Arc::new(AtomicUsize::new(0));
        let hold = Arc::new(tokio::sync::Notify::new());
        let job = || {
            let (started, finished, hold) = (started.clone(), finished.clone(), hold.clone());
            async move {
                started.fetch_add(1, Ordering::SeqCst);
                hold.notified().await;
                finished.fetch_add(1, Ordering::SeqCst);
            }
        };
        for _ in 0..WORK_AT_ONCE + WORK_WAITING {
            assert!(work.run(job()));
        }
        // One more than may wait is refused.
        assert!(!work.run(job()));
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(started.load(Ordering::SeqCst), WORK_AT_ONCE);
        // The call ends: nothing that was going or waiting goes on.
        work.end();
        hold.notify_waiters();
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(finished.load(Ordering::SeqCst), 0);
        assert_eq!(started.load(Ordering::SeqCst), WORK_AT_ONCE);
        assert!(!work.run(job()));
    }

    #[tokio::test]
    async fn an_avatar_is_read_no_further_than_its_limit() {
        let part = || Ok::<_, std::convert::Infallible>(vec![7u8; 64 * 1024]);
        // A body that never ends is given up once it passes the limit.
        let endless = futures_util::stream::repeat_with(part);
        let read = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            read_capped(endless, AVATAR_MAX_BYTES),
        )
        .await
        .expect("an endless avatar was read on");
        assert!(read.is_err());
        // One within the limit is read whole.
        let small = futures_util::stream::iter([part(), part()]);
        assert_eq!(
            read_capped(small, AVATAR_MAX_BYTES).await.unwrap().len(),
            128 * 1024
        );
    }

    #[test]
    fn only_a_message_the_checks_can_read_reaches_the_driver_as_they_read_it() {
        for refused in [
            "not json",
            "[1, 2]",
            r#"{"action": "send_to_device"}"#,
            r#"{"api": "fromWidget"}"#,
            r#"{"api": "toWidget", "action": "capabilities"}"#,
            r#"{"api": "elsewhere", "action": "send_event"}"#,
        ] {
            assert!(widget_message(refused).is_err(), "{refused}");
        }
        // A key named twice: the driver gets the one that was checked.
        let twice = r#"{"api": "fromWidget", "action": "send_event", "data": {"type": "a"}, "data": {"type": "b"}}"#;
        let read = widget_message(twice).unwrap();
        assert_eq!(read["data"]["type"], "b");
        assert_eq!(read.to_string().matches("\"data\"").count(), 1);
        assert!(
            widget_message(r#"{"api": "toWidget", "action": "capabilities", "response": {}}"#)
                .is_ok()
        );
    }

    #[tokio::test]
    async fn a_well_known_document_is_read_no_further_and_no_longer_than_its_limits() {
        let part = || Ok::<_, std::convert::Infallible>(vec![b' '; 16 * 1024]);
        let patience = std::time::Duration::from_millis(200);
        // A document that never ends is given up once it passes the limit.
        let endless = futures_util::stream::repeat_with(part);
        let read = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            well_known_document(endless, patience),
        )
        .await
        .expect("an endless document was read on");
        assert_eq!(read, None);
        // One that stops sending is given up when the patience is over.
        let stalled = futures_util::stream::iter([part()]).chain(futures_util::stream::pending());
        let read = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            well_known_document(stalled, patience),
        )
        .await
        .expect("a stalled document was waited for");
        assert_eq!(read, None);
        let small = futures_util::stream::iter([Ok::<_, std::convert::Infallible>(
            br#"{"m.homeserver":{}}"#.to_vec(),
        )]);
        assert!(well_known_document(small, patience).await.is_some());
    }

    #[test]
    fn a_call_shows_only_the_avatars_of_its_room_and_members() {
        let uri = |s: &str| OwnedMxcUri::from(s);
        let (room, bob, other) = (
            uri("mxc://example.org/room"),
            uri("mxc://example.org/bob"),
            uri("mxc://example.org/anything"),
        );
        let members = || [None, Some(bob.as_ref())];
        assert!(shown(&room, Some(&room), members()));
        assert!(shown(&bob, Some(&room), members()));
        assert!(shown(&bob, None, members()));
        assert!(!shown(&other, Some(&room), members()));
        assert!(!shown(&other, None, [None]));
    }

    #[test]
    fn call_ids_cannot_be_guessed_from_an_earlier_run() {
        // A backend that starts again starts its calls with other names.
        let first = new_call_id();
        let again = new_call_id();
        assert_ne!(first, again);
        assert!(first.len() >= "call-".len() + 16, "{first}");
    }

    #[test]
    fn only_the_hosting_connection_speaks_for_the_widget() {
        let sink = || -> crate::conn::Sink { Arc::new(|_| {}) };
        let host = Connection::new(sink());
        let other = Connection::new(sink());
        let hosting = Arc::downgrade(&host);
        assert!(hosted_by(&hosting, &host));
        assert!(!hosted_by(&hosting, &other));
        drop(host);
        assert!(!hosted_by(&hosting, &other));
    }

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

    fn provider() -> Provider {
        Provider {
            own_key: super::super::membership::own_key("@alice:example.org", "ALICEDEVICE", "11"),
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
        // Not the bare user ID, nor another form of the key.
        let bare =
            "org.matrix.msc2762.send.state_event:org.matrix.msc3401.call.member#@alice:example.org";
        let unprefixed = "org.matrix.msc2762.send.state_event:org.matrix.msc3401.call.member#@alice:example.org_ALICEDEVICE_m.call";
        let short = "org.matrix.msc2762.send.state_event:org.matrix.msc3401.call.member#_@alice:example.org_ALICEDEVICE";
        assert_eq!(
            granted(&[own, other, any, name, bare, unprefixed, short]),
            vec![own.to_owned()]
        );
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

    #[test]
    fn a_calls_keys_never_go_to_the_room() {
        let keys = [
            "org.matrix.msc2762.send.event:io.element.call.encryption_keys",
            "org.matrix.msc2762.receive.event:io.element.call.encryption_keys",
        ];
        assert!(granted(&keys).is_empty());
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
    fn a_livekit_transport_names_only_addresses_element_call_can_reach() {
        let good = json!({ "type": "livekit", "livekit_service_url": "https://jwt.example.org" });
        assert!(is_livekit(&good));
        for broken in [
            json!({ "type": "livekit", "livekit_service_url": "not an address" }),
            json!({ "type": "livekit", "livekit_service_url": "javascript:alert(1)" }),
            json!({ "type": "livekit", "livekit_service_url": 7 }),
            json!({
                "type": "livekit",
                "livekit_service_url": "https://jwt.example.org",
                "url": "nonsense"
            }),
            json!({ "type": "m.livekit", "url": "file:///etc/passwd" }),
        ] {
            assert!(!is_livekit(&broken), "{broken}");
            assert_eq!(usable(vec![broken]), Vec::<Value>::new());
        }
        assert!(is_livekit(
            &json!({ "type": "m.livekit", "url": "wss://sfu.example.org", "server_name": "example.org" })
        ));
    }

    #[test]
    fn a_well_known_list_without_a_usable_livekit_focus_gives_way() {
        assert_eq!(
            with_livekit(vec![
                json!({ "type": "livekit", "livekit_service_url": "nope" })
            ]),
            None
        );
        assert_eq!(with_livekit(vec![json!({ "type": "other" })]), None);
        let good = json!({ "type": "livekit", "livekit_service_url": "https://jwt.example.org" });
        assert_eq!(
            with_livekit(vec![json!({ "type": "livekit" }), good.clone()]),
            Some(vec![good])
        );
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
    fn a_key_send_that_failed_is_tried_again_three_times() {
        let failed = |request_id: &str, response: Value| {
            json!({ "api": "fromWidget", "action": "send_to_device", "requestId": request_id,
                "data": { "type": "io.element.call.encryption_keys", "messages": {
                    "@bob:example.org": { "B1": { "k": 1 }, "B2": { "k": 2 } } } },
                "response": response })
        };
        // As a whole: to every device again.
        let whole = failed("k1", json!({ "error": { "message": "offline" } }));
        let (again, wait) = next_attempt(&whole).unwrap();
        assert_eq!(again["requestId"], "dirac-retry-0-k1");
        assert_eq!(wait, RETRY_AFTER[0]);
        assert_eq!(
            again["data"]["messages"], whole["data"]["messages"],
            "every device"
        );
        assert!(again.get("response").is_none());
        // Its own failure is tried again, until the attempts are used up.
        let mut answer = whole.clone();
        answer["requestId"] = again["requestId"].clone();
        let mut attempts = vec![again["requestId"].clone()];
        while let Some((again, _)) = next_attempt(&answer) {
            answer["requestId"] = again["requestId"].clone();
            attempts.push(again["requestId"].clone());
            if attempts.len() > 5 {
                break;
            }
        }
        assert_eq!(
            attempts,
            [
                json!("dirac-retry-0-k1"),
                json!("dirac-retry-1-k1"),
                json!("dirac-retry-2-k1"),
            ]
        );
        // In part: only to the devices not reached.
        let part = failed("k2", json!({ "failures": { "@bob:example.org": ["B2"] } }));
        let (again, _) = next_attempt(&part).unwrap();
        assert_eq!(
            again["data"]["messages"],
            json!({ "@bob:example.org": { "B2": { "k": 2 } } })
        );
        // Delivered: nothing.
        assert!(next_attempt(&failed("k3", json!({}))).is_none());
    }

    #[test]
    fn a_call_server_that_has_only_the_older_token_endpoint_is_told_apart() {
        // A current server refuses the empty request; an older one has no
        // such endpoint and refuses it at the other.
        assert_eq!(only_older_endpoint(Some(400), None), Some(false));
        assert_eq!(only_older_endpoint(Some(401), Some(404)), Some(false));
        assert_eq!(only_older_endpoint(Some(404), Some(400)), Some(true));
        assert_eq!(only_older_endpoint(Some(405), Some(401)), Some(true));
        // What does not say the current endpoint is missing says nothing:
        // no answer, or a server error, at either.
        assert_eq!(only_older_endpoint(None, Some(400)), None);
        assert_eq!(only_older_endpoint(Some(404), Some(500)), None);
        assert_eq!(only_older_endpoint(Some(502), Some(400)), None);
        assert_eq!(only_older_endpoint(None, None), None);
        assert_eq!(only_older_endpoint(Some(404), Some(404)), None);
        assert_eq!(only_older_endpoint(Some(404), None), None);
    }

    #[test]
    fn a_discovery_that_offers_nothing_leaves_nothing_offered() {
        let mut scope = Scope::default();
        let own = "@me:example.org";
        let offer = [json!({ "type": "livekit", "url": "https://sfu.example.org" })];
        assert_eq!(
            transports_answer(&mut scope, &offer, own)["rtc_transports"],
            json!(offer)
        );
        assert_eq!(scope.offered_count(), 1);
        let answer = transports_answer(&mut scope, &[], own);
        assert!(answer.get("rtc_transports").is_none());
        assert_eq!(scope.offered_count(), 0);
    }

    #[test]
    fn only_a_call_server_on_the_internet_is_asked() {
        let asked = |url: &str| reachable_publicly(&url::Url::parse(url).unwrap());
        assert!(asked("https://jwt.example.org/"));
        assert!(asked("https://203.0.114.7/livekit"));
        for not in [
            "http://jwt.example.org",
            "https://localhost:8080",
            "https://router",
            "https://jwt.localhost",
            "https://127.0.0.1",
            "https://10.1.2.3",
            "https://172.16.0.1",
            "https://169.254.1.1",
            "https://100.64.0.1",
            "https://0.0.0.0",
            "https://[::1]",
            "https://[fd00::1]",
            "https://[fe80::1]",
            "https://[::ffff:10.0.0.1]",
        ] {
            assert!(!asked(not), "{not}");
        }
    }

    #[test]
    fn an_answer_carries_the_request() {
        let request = json!({ "api": "fromWidget", "action": "x", "requestId": "1", "widgetId": "w", "data": {} });
        let answered: Value = serde_json::from_str(&answer(request, json!({ "a": 1 }))).unwrap();
        assert_eq!(answered["requestId"], "1");
        assert_eq!(answered["response"], json!({ "a": 1 }));
    }
}
