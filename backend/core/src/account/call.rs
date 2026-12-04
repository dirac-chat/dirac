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
    calls::{CallParams, CallUpdate, FromWidgetParams, RtcTransports},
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
        ActionCheck, Capabilities, CapabilitiesProvider, WidgetDriver, WidgetDriverHandle,
        WidgetSettings, request::WidgetAction,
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
    /// The widget the call runs, as its settings name it.
    widget_id: String,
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
    /// The call's claim on its room, from its start.
    reservation: Option<membership::Reservation>,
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
        // The room is no longer this call's: its leave may go on.
        self.reservation.take();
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

/// Whether the call `id` is the one this account runs, in a room it is
/// still joined to: what every action of the call is checked for last, right
/// before it goes out.
fn still_running(calls: &Mutex<Option<Running>>, id: &str, room: &matrix_sdk::Room) -> bool {
    room.state() == matrix_sdk::RoomState::Joined
        && calls
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|running| running.id == id)
}

/// Of the devices listed, those in the room's call now (`call_members`),
/// while the call `id` runs there.
fn in_call_now(
    room: matrix_sdk::Room,
    calls: Arc<Mutex<Option<Running>>>,
    id: String,
) -> matrix_sdk::widget::RecipientCheck {
    Arc::new(move |listed| {
        let (room, calls, id) = (room.clone(), calls.clone(), id.clone());
        Box::pin(async move {
            // A store that cannot be read fails the send: nothing goes out,
            // and the widget is answered an error.
            let devices = call_scope::Room::of(&call_members::devices_in(&room).await?).devices;
            if !still_running(&calls, &id, &room) {
                return Err("the call is over".to_owned());
            }
            Ok(listed
                .into_iter()
                .filter(|(user, device): &(OwnedUserId, OwnedDeviceId)| {
                    devices.contains(&(user.to_string(), device.to_string()))
                })
                .collect())
        })
    })
}

/// Every action of the widget checked again right before the driver runs
/// it, against the call's record and the room as they are then: what was
/// admitted when the widget asked may no longer be the call's.
fn checked_when_run(
    active: Weak<Active>,
    room: matrix_sdk::Room,
    scope: Arc<Mutex<Scope>>,
    id: String,
) -> ActionCheck {
    Arc::new(move |action| {
        let (active, room, scope, id) = (active.clone(), room.clone(), scope.clone(), id.clone());
        Box::pin(async move {
            let Some(active) = active.upgrade() else {
                return Err("the call is over".to_owned());
            };
            active
                .in_scope(room.room_id(), &scope, &action, true)
                .await
                .map_err(str::to_owned)?;
            // A membership is recorded right before it goes out, so that it
            // is left whatever becomes of its answer.
            if let WidgetAction::SendEvent(sent) = &action
                && let Some(key) = written_key(sent)
                && let Err(error) = active.memberships.record.writing(room.room_id(), key).await
            {
                tracing::warn!(%error, "could not record a call membership");
                return Err("the membership could not be recorded".to_owned());
            }
            // Last, after every read: the call is still this one, and the
            // account still in its room.
            if !still_running(&active.calls.current, &id, &room) {
                return Err("the call is over".to_owned());
            }
            Ok(())
        })
    })
}

/// The widget's answer to the `get_rtc_transports` it asked as discovery
/// `asked`, from what the homeserver offers now. That offer, nothing
/// included, is all a token may be asked from. An answer to a discovery that
/// a later one overtook is an error, and changes nothing.
fn transports_answer(scope: &mut Scope, asked: u64, transports: &[Value], own: &str) -> Value {
    if !scope.discovered(asked, transports, own) {
        error_response("a later discovery of the transports was asked")
    } else if transports.is_empty() {
        error_response("the homeserver offers no RTC transport")
    } else {
        json!({ "rtc_transports": transports })
    }
}

/// The widget actions the tests name.
#[cfg(test)]
pub(crate) const GET_RTC_TRANSPORTS: &str = "org.matrix.msc4515.get_rtc_transports";
#[cfg(test)]
pub(crate) const DOWNLOAD_FILE: &str = "org.matrix.msc4039.download_file";
#[cfg(test)]
pub(crate) const LIVEKIT_GET_TOKEN: &str = "org.matrix.msc4533.rtc_livekit_get_token";
#[cfg(test)]
pub(crate) const LIVEKIT_DELEGATE_LEAVE: &str =
    "org.matrix.msc4533.rtc_livekit_delegate_delayed_leave";
/// The answer to a request of the widget when too many wait.
const TOO_MANY: &str = "too many requests at once";
/// The request IDs of the to-device sends tried again here.
const RETRY: &str = "dirac-retry-";
/// The request IDs of the state updates made here, when the widget's view of
/// the call changes without a state update of the driver's.
const RESTATED: &str = "dirac-state-";
/// The request IDs of the keys sent here to devices a send left out, with
/// when the first send left them out: `dirac-resent-{ms}-{random}`.
const RESENT: &str = "dirac-resent-";
/// The request IDs of the keys given to the widget here after they waited
/// for their device to join (the driver's own request was answered when the
/// key came).
const RELEASED: &str = "dirac-early-";
/// The widget's request to read events.
const READ_EVENTS: &str = "org.matrix.msc2876.read_events";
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
        let conn = emitter.connection();
        // An answer, also a retry of one, only while the ring it answers is
        // that caller's call: never a plain join of whatever call is there.
        if let Some(ring) = &params.answering
            && !self
                .may_answer(&room, ring, params.launch.as_deref(), &conn)
                .await
        {
            return Err(BackendError::bad_request(super::rings::RING_ENDED));
        }
        let settings = WidgetSettings::new(params.widget_id.clone(), true, &params.url)
            .map_err(|e| BackendError::bad_request(format!("the widget's address: {e}")))?;

        // Taken before anything is waited for, so that two connections that
        // start at once cannot both get it.
        let id = new_call_id();
        let (answers, mut answered) = mpsc::unbounded_channel();
        let (driver, handle) = WidgetDriver::new(settings);
        // The call's keys go only to the devices in the call as the room
        // has it when they are sent, the SDK's own attempts included, and
        // never in the clear.
        let scope: Arc<Mutex<Scope>> = Arc::default();
        let driver = driver
            .with_recipient_check(in_call_now(
                room.clone(),
                self.calls.current.clone(),
                id.clone(),
            ))
            .with_action_check(checked_when_run(
                Arc::downgrade(self),
                room.clone(),
                scope.clone(),
                id.clone(),
            ));
        let handle = Arc::new(handle);
        let ready = Arc::new(tokio::sync::Notify::new());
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
                widget_id: params.widget_id.clone(),
                conn: Arc::downgrade(&conn),
                driver: handle.clone(),
                answers,
                scope: scope.clone(),
                work,
                task,
            });
        }
        // The call is admitted: an answer's retries may follow it.
        if let Some(ring) = &params.answering {
            self.rings
                .accepted(ring, params.launch.as_deref(), &conn, now_ms());
        }
        // From here nothing refuses the call before it owns its room, and
        // its end leaves it: no leave clears the room meanwhile.
        let mut ending = Ending {
            current: self.calls.current.clone(),
            id: id.clone(),
            active: Arc::downgrade(self),
            reservation: Some(self.memberships.reserve(room.room_id())),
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
        // Who is joined decides who is in the call: once the member list is
        // in, the widget's view of the call is decided again.
        let (members_in, mut members_arrived) = mpsc::unbounded_channel::<()>();
        if !room.are_members_synced() {
            let fetching = room.clone();
            let arrived = members_in.clone();
            let fetch = spawn(async move {
                if let Err(error) = fetching.sync_members().await {
                    tracing::warn!(room = %fetching.room_id(), %error, "could not fetch the member list for a call");
                }
                let _ = arrived.send(());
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
            let next = {
                let from_driver = std::pin::pin!(handle.recv());
                let from_here = std::pin::pin!(answered.recv());
                // Never ends: `members_in` is held here.
                let arrived = std::pin::pin!(members_arrived.recv());
                match select(from_driver, select(from_here, arrived)).await {
                    Either::Left((message, _)) => Some((message, true)),
                    Either::Right((Either::Left((message, _)), _)) => Some((message, false)),
                    Either::Right((Either::Right(_), _)) => None,
                }
            };
            // A call ends with the account's place in its room.
            if room.state() != matrix_sdk::RoomState::Joined {
                return Err(BackendError::bad_request(
                    "the account is no longer in the call's room",
                ));
            }
            let given = match next {
                Some((Some(message), from_driver)) => {
                    self.passes(
                        &room,
                        &handle,
                        &scope,
                        &params.widget_id,
                        message,
                        from_driver,
                    )
                    .await
                }
                Some((None, _)) => {
                    return Err(BackendError::internal("the call's widget driver stopped"));
                }
                None => {
                    self.restate(&room, &handle, &scope, &params.widget_id)
                        .await
                }
            };
            for message in given {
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
        let (driver, answers, room_id, widget_id, scope, work) = {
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
                        running.widget_id.clone(),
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
        // The widget's answers to the requests made here (state updates,
        // keys that waited) are not the driver's to read.
        if message.get("api").and_then(Value::as_str) == Some("toWidget")
            && message
                .get("requestId")
                .and_then(Value::as_str)
                .is_some_and(|id| id.starts_with(RESTATED) || id.starts_with(RELEASED))
        {
            return Ok(());
        }
        // Every `fromWidget` message is a request to the driver; the others
        // answer the driver's own requests. A request is read once, as the
        // driver reads it, and checked on what was read.
        let request = (message.get("api").and_then(Value::as_str) == Some("fromWidget"))
            .then(|| message.clone());
        let action = match &request {
            Some(request) => match call_scope::read(request, &widget_id) {
                Ok(action) => Some(action),
                Err(reason) => {
                    let _ = answers.send(answer(request.clone(), error_response(&reason)));
                    return Ok(());
                }
            },
            None => None,
        };
        if let (Some(request), Some(action)) = (&request, &action)
            && let Err(reason) = self.in_scope(&room_id, &scope, action, false).await
        {
            let _ = answers.send(answer(request.clone(), error_response(reason)));
            return Ok(());
        }
        match (action, request.clone()) {
            (Some(WidgetAction::GetRtcTransports), Some(request)) => {
                let active = self.clone();
                let refused = (answers.clone(), request.clone());
                let asked = scope.lock().unwrap().discovery_asked();
                let job = async move {
                    let response = match active.rtc_transports().await {
                        Ok(found) => transports_answer(
                            &mut scope.lock().unwrap(),
                            asked,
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
            (Some(WidgetAction::DownloadFile { content_uri }), Some(request)) => {
                let active = self.clone();
                let room_id = room_id.clone();
                let refused = (answers.clone(), request.clone());
                let job = async move {
                    let response = match active.avatar(&room_id, content_uri).await {
                        Ok(file) => json!({ "file": file }),
                        Err(error) => error_response(&error.message),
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

    /// Checks an action of the widget against what the call may do
    /// (`call_scope`), when the widget asks and when the driver runs it
    /// (`at_run`). What the homeserver holds is read only when it runs.
    async fn in_scope(
        &self,
        room_id: &matrix_sdk::ruma::RoomId,
        scope: &Mutex<Scope>,
        action: &WidgetAction,
        at_run: bool,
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
        let room = match Scope::needs(action) {
            call_scope::Needs::Nothing => call_scope::Room::default(),
            call_scope::Needs::Room => match self.client.get_room(room_id) {
                Some(room) => call_scope::Room::of(
                    &call_members::devices_in(&room)
                        .await
                        .map_err(|_| "the call's members could not be read")?,
                ),
                None => call_scope::Room::default(),
            },
        };
        scope.lock().unwrap().check(&call, &room, action)?;
        // A membership is written, now or later, only over what this device
        // may replace: read from the homeserver right before it goes out.
        if at_run
            && matches!(action, WidgetAction::SendEvent(sent) if sent.event_type == MEMBERSHIP)
        {
            let held = membership::Homeserver::held(self, room_id, &own_key, false)
                .await
                .map_err(|_| "the membership under this device's key could not be read")?;
            if !membership::may_replace(held.as_ref(), self.user_id.as_str(), &device_id) {
                return Err("another device's membership is under this device's key");
            }
        }
        Ok(())
    }

    /// What reaches the widget of a message for it, one of the driver's or
    /// an answer made here: nothing, the message, or the message with the
    /// room's call memberships in it as the call has them
    /// (`call_members::projected`), and what that changes. Takes in what the
    /// call did from the driver's answers, sends a key again to the devices
    /// it did not reach, and keeps to-device messages of other rooms and
    /// strangers from the widget.
    async fn passes(
        &self,
        room: &matrix_sdk::Room,
        driver: &Arc<WidgetDriverHandle>,
        scope: &Mutex<Scope>,
        widget_id: &str,
        message: String,
        from_driver: bool,
    ) -> Vec<String> {
        // Nothing the widget cannot be checked for reaches it.
        let Ok(mut parsed) = serde_json::from_str::<Value>(&message) else {
            return Vec::new();
        };
        scope.lock().unwrap().told(&parsed);
        let action = parsed
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        if parsed.get("api").and_then(Value::as_str) == Some("fromWidget")
            && parsed.get("response").is_some()
        {
            scope.lock().unwrap().answered(&parsed);
            // A refusal made here is never tried again: only what the
            // driver could not deliver.
            if from_driver && let Some((mut again, wait)) = next_attempt(&parsed) {
                let driver = driver.clone();
                let room = room.clone();
                spawn(async move {
                    matrix_sdk::sleep::sleep(wait).await;
                    // Only to the devices still in the call: one that left
                    // meanwhile gets nothing more.
                    let Ok(devices) = call_members::devices_in(&room).await else {
                        return;
                    };
                    let devices = call_scope::Room::of(&devices);
                    if call_scope::only_to(&mut again, &devices.devices) {
                        driver.send(again.to_string());
                    }
                });
            }
            // A device the send left out gets its key if it joins soon, and
            // at once if it joined while the send went: kept from when the
            // first send left it out.
            let mut released = Vec::new();
            if from_driver && action == "send_to_device" {
                let since = resent_since(&parsed).unwrap_or_else(now_ms);
                if scope.lock().unwrap().omitted.keep(since, &parsed)
                    && let Ok(devices) = call_members::devices_in(room).await
                {
                    released =
                        self.release(room.room_id().as_str(), driver, scope, widget_id, &devices);
                }
            }
            // The answers to the sends tried again or made here are not the
            // widget's.
            if attempt_of(&parsed).is_some() || is_resent(&parsed) {
                return released;
            }
            if !released.is_empty() {
                released.insert(0, message);
                return released;
            }
            if action == READ_EVENTS
                && let Some(Value::Array(events)) = parsed.pointer_mut("/response/events")
            {
                // History: only what holds its key now is given, and nothing
                // of it counts as given live.
                let read = std::mem::take(events);
                *events = self
                    .project(room, scope, read, false)
                    .await
                    .into_iter()
                    .flatten()
                    .collect();
                return vec![parsed.to_string()];
            }
            return vec![message];
        }
        if parsed.get("api").and_then(Value::as_str) != Some("toWidget") {
            return vec![message];
        }
        match action.as_str() {
            "update_state" => {
                let mut changes_who = false;
                if let Some(Value::Array(events)) = parsed.pointer_mut("/data/state") {
                    changes_who = events.iter().any(|event| {
                        matches!(
                            event.get("type").and_then(Value::as_str),
                            Some(MEMBERSHIP | "m.room.member")
                        )
                    });
                    let delivered = std::mem::take(events);
                    *events = self
                        .project(room, scope, delivered, true)
                        .await
                        .into_iter()
                        .flatten()
                        .collect();
                }
                let mut given = vec![parsed.to_string()];
                // A member that joined or left changes who is in the call.
                if changes_who {
                    given.extend(self.restate(room, driver, scope, widget_id).await);
                }
                given
            }
            "send_event" => {
                let kind = parsed.pointer("/data/type").and_then(Value::as_str);
                let changes_who = matches!(kind, Some(MEMBERSHIP | "m.room.member"));
                if kind == Some(MEMBERSHIP)
                    && let Some(event) = parsed.get("data").cloned()
                {
                    match self.project(room, scope, vec![event], true).await.pop() {
                        Some(Some(projected)) => parsed["data"] = projected,
                        // Not what holds its key now: the widget is not told
                        // of it, and the driver's request is answered here.
                        _ => {
                            driver.send(answer(parsed, json!({})));
                            return Vec::new();
                        }
                    }
                }
                let mut given = vec![parsed.to_string()];
                if changes_who {
                    given.extend(self.restate(room, driver, scope, widget_id).await);
                }
                given
            }
            "send_to_device" => {
                // Unreadable members: the key waits, as for a device not in
                // the call yet.
                let devices = call_members::devices_in(room).await.unwrap_or_default();
                let (given, answered) = incoming_key(
                    parsed,
                    room.room_id().as_str(),
                    &devices,
                    &mut scope.lock().unwrap().early,
                    now_ms(),
                );
                if let Some(answered) = answered {
                    driver.send(answered);
                }
                given
            }
            _ => vec![message],
        }
    }

    /// Gives `events` as the widget is given the room's call memberships,
    /// decided on the room's state as stored (`call_members::projected`):
    /// None for one that is not the event that holds its key now. What is
    /// given `live` (a state update, a timeline event) is remembered as
    /// given, for [`Self::restate`]; a read of history is not.
    async fn project(
        &self,
        room: &matrix_sdk::Room,
        scope: &Mutex<Scope>,
        events: Vec<Value>,
        live: bool,
    ) -> Vec<Option<Value>> {
        if !events
            .iter()
            .any(|event| event.get("type").and_then(Value::as_str) == Some(MEMBERSHIP))
        {
            return events.into_iter().map(Some).collect();
        }
        // A store that cannot be read gives the widget no membership as the
        // room's now; the next state update gives them again.
        let (current, devices) = match call_members::call_state(room).await {
            Ok(stored) => (stored.current(), stored.devices()),
            Err(_) => Default::default(),
        };
        let mut scope = scope.lock().unwrap();
        events
            .into_iter()
            .map(|event| {
                let given = call_members::projected(event, &current, &devices)?;
                if live
                    && given.get("type").and_then(Value::as_str) == Some(MEMBERSHIP)
                    && let Some(key) = given.get("state_key").and_then(Value::as_str)
                {
                    scope.given.insert(key.to_owned(), counts(&given));
                }
                Some(given)
            })
            .collect()
    }

    /// What the widget is given when who is in the call changed without the
    /// driver saying so (a member joined or left, the member list came in):
    /// a state update of the memberships it was given that count otherwise
    /// now, each after the member state of its sender when it counts now
    /// (Element Call counts a membership only of a member it knows joined),
    /// all naming the room, and the keys that waited for a device now in the
    /// call. A key a send left out goes to its device now if it joined.
    async fn restate(
        &self,
        room: &matrix_sdk::Room,
        driver: &WidgetDriverHandle,
        scope: &Mutex<Scope>,
        widget_id: &str,
    ) -> Vec<String> {
        let Ok(stored) = call_members::call_state(room).await else {
            return Vec::new();
        };
        let devices = stored.devices();
        let changed = restated(&stored, &devices, &mut scope.lock().unwrap().given);
        let mut members = Vec::new();
        for event in &changed {
            if counts(event)
                && let Some(sender) = event.get("sender").and_then(Value::as_str)
                && let Some(member) = member_state(room, sender).await
            {
                members.push(member);
            }
        }
        let mut given: Vec<String> =
            restate_message(widget_id, room.room_id().as_str(), members, changed)
                .into_iter()
                .collect();
        given.extend(self.release(room.room_id().as_str(), driver, scope, widget_id, &devices));
        given
    }

    /// The keys that waited for devices now in the call (`devices`), for the
    /// widget under request IDs of their own (the driver's were answered when
    /// they came); and the keys a send left out, sent to those devices now.
    fn release(
        &self,
        room_id: &str,
        driver: &WidgetDriverHandle,
        scope: &Mutex<Scope>,
        widget_id: &str,
        devices: &[call_members::CallDevice],
    ) -> Vec<String> {
        let mut scope = scope.lock().unwrap();
        for (since, data) in scope.omitted.due(now_ms(), devices) {
            driver.send(
                json!({
                    "api": "fromWidget",
                    "widgetId": widget_id,
                    "requestId": format!("{RESENT}{since}-{}", crate::util::random_id()),
                    "action": "send_to_device",
                    "data": data,
                })
                .to_string(),
            );
        }
        released(scope.early.release(now_ms(), room_id, devices))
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
/// service, an SFU address (MSC4195), or both, each a plain web address
/// ([`call_members::addresses_usable`]).
fn is_livekit(transport: &Value) -> bool {
    call_members::is_livekit_kind(transport)
        && (transport.get("livekit_service_url").is_some() || transport.get("url").is_some())
        && call_members::addresses_usable(transport)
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

/// Now, in milliseconds since the epoch.
fn now_ms() -> u64 {
    u64::from(matrix_sdk::ruma::MilliSecondsSinceUnixEpoch::now().0)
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

/// The key a send writes this device's membership under, at once: one that
/// is not the empty membership, which a leave has no need to clear.
fn written_key(sent: &matrix_sdk::widget::request::SendEvent) -> Option<&str> {
    let content: Value = serde_json::from_str(sent.content.get()).ok()?;
    let joins = sent.event_type == MEMBERSHIP
        && sent.delay.is_none()
        && content
            .as_object()
            .is_some_and(|content| !content.is_empty());
    joins.then_some(sent.state_key.as_deref()?)
}

/// Of the room's call memberships as stored, those the widget was given that
/// count otherwise now (`devices`), as it is to be given them; `given` is
/// brought up to date.
fn restated(
    stored: &call_members::CallState,
    devices: &[call_members::CallDevice],
    given: &mut std::collections::HashMap<String, bool>,
) -> Vec<Value> {
    let current = stored.current();
    stored
        .events
        .iter()
        .filter_map(|event| {
            let key = event.get("state_key").and_then(Value::as_str)?;
            let was = *given.get(key)?;
            let now = call_members::projected(event.clone(), &current, devices)?;
            let counts = counts(&now);
            (counts != was).then(|| {
                given.insert(key.to_owned(), counts);
                now
            })
        })
        .collect()
}

/// The state update that gives the widget `changed` memberships, each naming
/// the room as the widget requires of what it takes in, after the member
/// state of their senders (`members`): Element Call counts a membership
/// only of a member it knows joined.
fn restate_message(
    widget_id: &str,
    room_id: &str,
    members: Vec<Value>,
    changed: Vec<Value>,
) -> Option<String> {
    if changed.is_empty() {
        return None;
    }
    let mut state = members;
    state.extend(changed);
    for event in &mut state {
        event["room_id"] = Value::from(room_id);
    }
    Some(
        json!({
            "api": "toWidget",
            "widgetId": widget_id,
            "requestId": format!("{RESTATED}{}", crate::util::random_id()),
            "action": "update_state",
            "data": { "state": state },
        })
        .to_string(),
    )
}

/// What becomes of a key the driver passes on for the widget (`message`):
/// what the widget is given now, and the answer the driver is given here.
/// A key that waits for its device (`early`), or never reaches the widget,
/// has the driver's request answered at once: it must not hold one of the
/// few requests the driver keeps open, which its state updates need too.
fn incoming_key(
    message: Value,
    room_id: &str,
    devices: &[call_members::CallDevice],
    early: &mut call_scope::EarlyKeys,
    now: u64,
) -> (Vec<String>, Option<String>) {
    let verdict = call_scope::incoming(&message, room_id, devices);
    if verdict == call_scope::Incoming::Pass {
        return (vec![message.to_string()], None);
    }
    let answered = answer(message.clone(), json!({}));
    if verdict == call_scope::Incoming::Wait {
        early.hold(now, message);
    }
    (Vec::new(), Some(answered))
}

/// Keys that waited for their device, as the widget is given them: under
/// request IDs of their own, whose answers stay here (the driver's own
/// requests were answered when the keys came).
fn released(keys: Vec<Value>) -> Vec<String> {
    keys.into_iter()
        .map(|mut message| {
            message["requestId"] = Value::from(format!("{RELEASED}{}", crate::util::random_id()));
            message.to_string()
        })
        .collect()
}

/// Whether a membership as the widget is given it counts: its content is not
/// empty.
fn counts(event: &Value) -> bool {
    event
        .get("content")
        .and_then(Value::as_object)
        .is_some_and(|content| !content.is_empty())
}

/// Whether an answer is to a key sent here to a device a send left out.
fn is_resent(answer: &Value) -> bool {
    answer
        .get("requestId")
        .and_then(Value::as_str)
        .is_some_and(|id| id.starts_with(RESENT))
}

/// When the first send left out the devices of a key sent again here: kept
/// from then, never from the answer to a resend.
fn resent_since(answer: &Value) -> Option<u64> {
    answer
        .get("requestId")
        .and_then(Value::as_str)?
        .strip_prefix(RESENT)?
        .split('-')
        .next()?
        .parse()
        .ok()
}

/// A member's state event in the room as stored, naming the room, as the
/// widget is given state.
async fn member_state(room: &matrix_sdk::Room, user_id: &str) -> Option<Value> {
    let found = room
        .get_state_event(StateEventType::RoomMember, user_id)
        .await
        .ok()??;
    let matrix_sdk::deserialized_responses::RawAnySyncOrStrippedState::Sync(raw) = found else {
        return None;
    };
    serde_json::from_str(raw.json().get()).ok()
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
            json!({ "type": "livekit", "livekit_service_url": "https://jwt.example.org/svc?v=1" }),
            json!({ "type": "livekit", "livekit_service_url": "https://jwt.example.org/svc?" }),
            json!({ "type": "livekit", "livekit_service_url": "https://jwt.example.org/svc#part" }),
            json!({ "type": "livekit", "livekit_service_url": "https://who@jwt.example.org" }),
            json!({ "type": "livekit", "livekit_service_url": "https://who:secret@jwt.example.org" }),
            json!({ "type": "m.livekit", "url": "wss://sfu.example.org/?room=1" }),
        ] {
            assert!(!is_livekit(&broken), "{broken}");
            assert_eq!(usable(vec![broken]), Vec::<Value>::new());
        }
        assert!(is_livekit(
            &json!({ "type": "m.livekit", "url": "wss://sfu.example.org", "server_name": "example.org" })
        ));
        // A service under a path is fine.
        assert!(is_livekit(
            &json!({ "type": "livekit", "livekit_service_url": "https://example.org/livekit/jwt" })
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
    fn a_discovery_that_offers_nothing_leaves_nothing_offered() {
        let mut scope = Scope::default();
        let own = "@me:example.org";
        let offer = [json!({ "type": "livekit", "url": "https://sfu.example.org" })];
        let asked = scope.discovery_asked();
        assert_eq!(
            transports_answer(&mut scope, asked, &offer, own)["rtc_transports"],
            json!(offer)
        );
        assert_eq!(scope.offered_count(), 1);
        let asked = scope.discovery_asked();
        let answer = transports_answer(&mut scope, asked, &[], own);
        assert!(answer.get("rtc_transports").is_none());
        assert_eq!(scope.offered_count(), 0);
    }

    #[test]
    fn an_overtaken_discovery_is_answered_an_error_and_changes_nothing() {
        let mut scope = Scope::default();
        let own = "@me:example.org";
        let offer = [json!({ "type": "livekit", "url": "https://sfu.example.org" })];
        let first = scope.discovery_asked();
        let second = scope.discovery_asked();
        let late = transports_answer(&mut scope, first, &offer, own);
        assert!(late.pointer("/error/message").is_some(), "{late}");
        assert_eq!(scope.offered_count(), 0);
        assert!(transports_answer(&mut scope, second, &offer, own)["rtc_transports"].is_array());
        assert_eq!(scope.offered_count(), 1);
    }

    fn key_message(device: &str) -> Value {
        json!({ "api": "toWidget", "widgetId": "w", "requestId": "driver-1",
            "action": "send_to_device", "data": {
                "type": "io.element.call.encryption_keys",
                "sender": "@bob:example.org", "sender_device": device,
                "content": { "room_id": "!room:example.org",
                    "member": { "claimed_device_id": device } } } })
    }

    #[test]
    fn a_key_that_waits_or_is_dropped_has_the_drivers_request_answered_at_once() {
        let mut early = call_scope::EarlyKeys::default();
        // More keys than the driver keeps requests open for: each waiting
        // one is answered to the driver as it comes.
        for _ in 0..20 {
            let (given, answered) = incoming_key(
                key_message("BOBPHONE"),
                "!room:example.org",
                &[],
                &mut early,
                1_000,
            );
            assert!(given.is_empty());
            let answered: Value = serde_json::from_str(&answered.unwrap()).unwrap();
            assert_eq!(answered["requestId"], "driver-1");
            assert_eq!(answered["api"], "toWidget");
            assert_eq!(answered["response"], json!({}));
        }
        assert_eq!(early.len(), 20);
        // One for another room is dropped, and answered too.
        let mut other = key_message("BOBPHONE");
        other["data"]["content"]["room_id"] = json!("!other:example.org");
        let (given, answered) = incoming_key(other, "!room:example.org", &[], &mut early, 1_000);
        assert!(given.is_empty() && answered.is_some());
        assert_eq!(early.len(), 20);
        // Released keys go to the widget under IDs whose answers stay here.
        let given = released(vec![key_message("BOBPHONE")]);
        let given: Value = serde_json::from_str(&given[0]).unwrap();
        assert!(given["requestId"].as_str().unwrap().starts_with(RELEASED));
    }

    #[test]
    fn a_restated_membership_names_the_room_after_its_senders_member_state() {
        let member = json!({ "type": "m.room.member", "state_key": "@bob:example.org",
            "sender": "@bob:example.org", "content": { "membership": "join" } });
        let changed = json!({ "type": MEMBERSHIP, "state_key": "_@bob:example.org_D_m.call",
            "sender": "@bob:example.org", "content": { "device_id": "D" } });
        let message = restate_message("w", "!room:example.org", vec![member], vec![changed]);
        let message: Value = serde_json::from_str(&message.unwrap()).unwrap();
        assert_eq!(message["action"], "update_state");
        let state = message["data"]["state"].as_array().unwrap();
        assert_eq!(state[0]["type"], "m.room.member");
        assert_eq!(state[1]["type"], MEMBERSHIP);
        assert!(
            state
                .iter()
                .all(|event| event["room_id"] == "!room:example.org")
        );
        assert!(restate_message("w", "!room:example.org", Vec::new(), Vec::new()).is_none());
    }

    #[test]
    fn a_resend_keeps_when_its_key_was_first_left_out() {
        let answer = json!({ "requestId": format!("{RESENT}1234-abc") });
        assert!(is_resent(&answer));
        assert_eq!(resent_since(&answer), Some(1234));
        assert_eq!(resent_since(&json!({ "requestId": "widget-1" })), None);
    }

    #[test]
    fn an_answer_carries_the_request() {
        let request = json!({ "api": "fromWidget", "action": "x", "requestId": "1", "widgetId": "w", "data": {} });
        let answered: Value = serde_json::from_str(&answer(request, json!({ "a": 1 }))).unwrap();
        assert_eq!(answered["requestId"], "1");
        assert_eq!(answered["response"], json!({ "a": 1 }));
    }
}
