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
    collections::BTreeSet,
    sync::{Arc, Mutex, Weak},
};

use dirac_protocol::{
    BackendError, ErrorCode,
    calls::{CallParams, CallUpdate, FromWidgetParams, RtcTransports},
    rooms::Membership,
};
use matrix_sdk::{
    executor::{JoinHandle, spawn},
    reqwest::{self, Method},
    ruma::{
        EventId, MxcUri, OwnedDeviceId, OwnedMxcUri, OwnedRoomId, OwnedUserId, UInt,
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
        ActionCheck, Capabilities, CapabilitiesProvider, CheckedRecipients, WidgetDriver,
        WidgetDriverHandle, WidgetSettings, request::WidgetAction,
    },
};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::{
    Active,
    call_bridge::{self, Bridge, Out, Roster},
    call_members,
    call_scope::{self, Scope},
    members_told::MembersTold,
    membership::{self, MEMBERSHIP, Owner},
    room::MembersFor,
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

/// How many new names and pictures of the account in a row are followed back
/// to the event a call started with.
const MOST_RENAMES: usize = 16;

/// The account's own member event in a room it is joined to.
#[derive(Clone, Debug, PartialEq)]
struct OwnJoin {
    event_id: String,
    /// It changed the account's name or picture there, and nothing else: the
    /// event it took the place of was a join too.
    renames: bool,
    /// The event it took the place of, where the homeserver says so.
    replaces: Option<String>,
}

/// The account's place in a room: its member event as stored, a new one at
/// every join.
async fn own_place(room: &matrix_sdk::Room) -> Option<OwnJoin> {
    let found = room
        .get_state_event(StateEventType::RoomMember, room.own_user_id().as_str())
        .await
        .ok()??;
    let matrix_sdk::deserialized_responses::RawAnySyncOrStrippedState::Sync(raw) = found else {
        return None;
    };
    OwnJoin::of(&crate::util::raw_value(&raw)?)
}

impl OwnJoin {
    /// From a member event, if it is a join.
    fn of(event: &Value) -> Option<Self> {
        let unsigned = &event["unsigned"];
        Some(Self {
            event_id: place_of(
                event["event_id"].as_str().map(str::to_owned),
                event.get("content").cloned(),
            )?,
            renames: unsigned["prev_content"]["membership"] == "join",
            replaces: unsigned["replaces_state"].as_str().map(str::to_owned),
        })
    }

    /// Whether it is the event `known`, or a new name or picture right
    /// after it.
    fn continues(&self, known: &str) -> bool {
        self.event_id == known
            || self.renames && (self.replaces.as_ref()).is_none_or(|before| before == known)
    }

    /// The join it took the place of in `room`, among the events at hand.
    async fn before(&self, room: &matrix_sdk::Room) -> Option<Self> {
        let id = EventId::parse(self.replaces.as_ref()?).ok()?;
        let (cache, _handles) = crate::util::room_event_cache(room).await?;
        let event = cache.find_event(&id).await.ok()??;
        let event = crate::util::raw_value(event.raw())?;
        let own =
            event["type"] == "m.room.member" && event["state_key"] == room.own_user_id().as_str();
        own.then(|| Self::of(&event)).flatten()
    }
}

/// A member event's place: its ID, if it is a join. A leave the sync had
/// not replaced yet when the account joined again is none: the join that
/// follows it is not another place.
fn place_of(event_id: Option<String>, content: Option<Value>) -> Option<String> {
    (content?.get("membership")?.as_str()? == "join")
        .then_some(event_id)
        .flatten()
}

/// The account's place in a call's room: the one it had when the call
/// started. Some homeservers leave the account's own member event out of the
/// sync, and it is fetched later (`reconcile::own_membership_task`): a call
/// that started without it takes the first place read after. A new name or
/// picture of the account is a new member event of the same place.
#[derive(Clone, Debug)]
struct Place(Arc<Mutex<Option<String>>>);

impl Place {
    fn new(at_start: Option<OwnJoin>) -> Self {
        Self(Arc::new(Mutex::new(at_start.map(|join| join.event_id))))
    }

    /// Whether `now` is still the call's place.
    fn is(&self, now: Option<OwnJoin>) -> bool {
        let mut known = self.0.lock().unwrap();
        let Some(now) = now else {
            return known.is_none();
        };
        let same = known.as_ref().is_none_or(|known| now.continues(known));
        if same {
            *known = Some(now.event_id);
        }
        same
    }

    /// Whether the account still has the call's place in `room`: also where
    /// a sync brought several new names and pictures at once.
    async fn holds(&self, room: &matrix_sdk::Room) -> bool {
        let Some(now) = own_place(room).await else {
            return self.is(None);
        };
        if self.is(Some(now.clone())) {
            return true;
        }
        let known = self.0.lock().unwrap().clone();
        let Some(known) = known.filter(|_| now.renames) else {
            return false;
        };
        // The events of the sync that brought it are there once it is
        // applied.
        drop(room.client().hold_applied_sync().await);
        let mut join = now.clone();
        for _ in 0..MOST_RENAMES {
            match join.before(room).await {
                Some(before) if before.continues(&known) => {
                    *self.0.lock().unwrap() = Some(now.event_id);
                    return true;
                }
                Some(before) if before.renames => join = before,
                _ => return false,
            }
        }
        false
    }
}

/// Whether the call `id` is the one this account runs, in a room it is
/// still joined to with the member event it had when the call started
/// (`place`): what every action of the call is checked for last, right
/// before it goes out, and what is checked before anything reaches the
/// widget. A leave and a join again since make another place, and end it.
async fn still_running(
    calls: &Mutex<Option<Running>>,
    id: &str,
    room: &matrix_sdk::Room,
    place: &Place,
) -> bool {
    runs_in(calls, id, room) && place.holds(room).await
}

/// Whether the call `id` is the one this account runs, in a room it is
/// joined to.
fn runs_in(calls: &Mutex<Option<Running>>, id: &str, room: &matrix_sdk::Room) -> bool {
    let this_call = calls
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|running| running.id == id);
    this_call && room.state() == matrix_sdk::RoomState::Joined
}

/// What a running call hears of its room.
#[derive(Debug, PartialEq)]
enum News {
    /// Its member list came: who is in it may have changed in any way.
    Listed,
    /// Someone came or left, or was told of.
    Member,
    /// Anything else of it changed.
    Room,
}

/// Watches the room of a running call. Where a sync skipped part of the room,
/// nothing says who left meanwhile, and the call's keys would go on for them:
/// the member list is fetched again at once.
struct Watch {
    active: Arc<Active>,
    room: matrix_sdk::Room,
    members: tokio::sync::broadcast::Receiver<matrix_sdk_base::RoomMembersUpdate>,
    told: tokio::sync::broadcast::Receiver<super::members_told::Changed>,
    info: eyeball::Subscriber<matrix_sdk::RoomInfo>,
    /// The fetch of the member list under way.
    fetch: Option<JoinHandle<()>>,
}

impl Watch {
    fn new(active: &Arc<Active>, room: &matrix_sdk::Room) -> Self {
        Self {
            members: room.room_member_updates_sender.subscribe(),
            told: active.members_told.subscribe(),
            info: room.subscribe_info(),
            active: active.clone(),
            room: room.clone(),
            fetch: None,
        }
    }

    /// Fetches the room's member list, which [`next`](Self::next) tells of.
    fn fetch(&self, why: MembersFor) -> JoinHandle<()> {
        let (active, room) = (self.active.clone(), self.room.clone());
        spawn(async move {
            active.fetch_members(&room, why).await;
        })
    }

    /// Waits for the member list a call starts with, where someone stored may
    /// have left. Whom the list only lacks is read alone
    /// ([`Active::learn_callers`]), and after an absence each key waits for
    /// the sync first ([`in_call_now`]).
    async fn start(&self) {
        if !self.room.members_usable_since(0) {
            // A large room on a slow homeserver: the call starts without
            // waiting longer, and the list comes in meanwhile.
            let fetch = self.fetch(MembersFor::Key(0));
            let _ = matrix_sdk::timeout::timeout(fetch, MEMBERS_PATIENCE).await;
        }
    }

    /// The next news of the room. May be given up while it waits.
    async fn next(&mut self) -> News {
        use matrix_sdk_base::RoomMembersUpdate;
        use tokio::sync::broadcast::error::RecvError;
        loop {
            let (active, room, fetch) = (&self.active, &self.room, &mut self.fetch);
            let wanted = async {
                if let Some(under_way) = fetch {
                    let _ = under_way.await;
                    *fetch = None;
                }
                active.members_wanted(room, MembersFor::Call).await;
            };
            tokio::select! {
                updated = self.members.recv() => return match updated {
                    Ok(RoomMembersUpdate::Partial { .. }) => News::Member,
                    Ok(RoomMembersUpdate::FullReload) | Err(RecvError::Lagged(_)) => News::Listed,
                    // The room holds the sender.
                    Err(RecvError::Closed) => std::future::pending().await,
                },
                // By the timeline alone.
                changed = self.told.recv() => match changed {
                    Ok(changed) if changed.room_id != self.room.room_id() => {}
                    _ => return News::Member,
                },
                _ = self.info.next() => return News::Room,
                () = wanted => self.fetch = Some(self.fetch(MembersFor::Call)),
            }
        }
    }
}

/// Says, asked later and at once, whether the call `id` still runs in `room`,
/// the room's stored members lack nobody's leave this device could know of
/// (`Room::members_known_since`), and no sync brought anything of the
/// room since now: that may be that somebody left it, or the call. The SDK
/// notes what a sync skipped before it tells of the sync, or saves it.
fn unchanged(
    calls: Arc<Mutex<Option<Running>>>,
    id: String,
    room: matrix_sdk::Room,
    members_told: &MembersTold,
) -> impl Fn() -> bool + use<> {
    let news = room.client().subscribe_to_room_updates(room.room_id());
    let told = members_told.subscribe();
    let epoch = room.state_epoch();
    let gap = room.members_gap_at();
    move || {
        runs_in(&calls, &id, &room)
            && room.members_known_since(0)
            && room.members_gap_at() == gap
            && room.state_epoch() == epoch
            && news.is_empty()
            && told.is_empty()
    }
}

/// Of the devices listed, those in the room's call now (`call_members`),
/// while the call `id` runs there. Where the sync skipped part of the room, or
/// may have after an absence (`Client::was_away`), someone may have been
/// removed: the member list is asked for first, and without it no key goes out
/// (the bridge tries a key that could not go again). Where somebody only came,
/// those stored as joined get the key, and the others once they are
/// (`Active::learn_callers`). What it finds holds as long as [`unchanged`]
/// says and none of the call memberships expires.
fn in_call_now(
    active: Weak<Active>,
    room: matrix_sdk::Room,
    calls: Arc<Mutex<Option<Running>>>,
    id: String,
    place: Place,
) -> matrix_sdk::widget::RecipientCheck {
    Arc::new(move |listed| {
        let (room, calls, id, place) = (room.clone(), calls.clone(), id.clone(), place.clone());
        let active = active.clone();
        Box::pin(async move {
            let active = active.upgrade().ok_or("the account is closed")?;
            // Whoever was removed while this device was away is still stored
            // until the sync tells, or else the list asked for now.
            if !room.members_usable_since(0) || !room.told_after_absence().await {
                // In a task of its own: the driver gives this up after a few
                // seconds, and a list that takes longer still comes.
                let (active, listed) = (active.clone(), room.clone());
                let fetch = spawn(async move {
                    active.fetch_members(&listed, MembersFor::Key(0)).await;
                });
                let _ = fetch.await;
            }
            if !room.members_known_since(0) {
                return Err("the room's members could not be read".to_owned());
            }
            // From before the devices are read: what changes meanwhile counts.
            let unchanged = unchanged(
                calls.clone(),
                id.clone(),
                room.clone(),
                &active.members_told,
            );
            // A store that cannot be read fails the send: nothing goes out,
            // and the widget is answered an error.
            let in_call = call_members::devices_listed(&room).await?;
            if !still_running(&calls, &id, &room, &place).await {
                return Err("the call is over".to_owned());
            }
            let mut until = u64::MAX;
            let devices = listed
                .into_iter()
                .filter(|(user, device): &(OwnedUserId, OwnedDeviceId)| {
                    let found = in_call
                        .iter()
                        .find(|known| known.user_id == *user && known.device_id == *device);
                    until = found.map_or(until, |known| until.min(known.expires_ts));
                    found.is_some()
                })
                .collect();
            let still = Arc::new(move || now_ms() < until && unchanged());
            Ok(CheckedRecipients { devices, still })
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
    place: Place,
) -> ActionCheck {
    Arc::new(move |action| {
        let (active, room, scope, id, place) = (
            active.clone(),
            room.clone(),
            scope.clone(),
            id.clone(),
            place.clone(),
        );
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
            // account still in its room as it was.
            if !still_running(&active.calls.current, &id, &room, &place).await {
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

        // The account's place in the room the call is bound to.
        let place = Place::new(own_place(&room).await);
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
                Arc::downgrade(self),
                room.clone(),
                self.calls.current.clone(),
                id.clone(),
                place.clone(),
            ))
            .with_action_check(checked_when_run(
                Arc::downgrade(self),
                room.clone(),
                scope.clone(),
                id.clone(),
                place.clone(),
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
        // what is stored. A subscribed room keeps them current. Held for the
        // call.
        let _timeline = self
            .timeline(
                &params.room_id,
                &dirac_protocol::timeline::Focus::Live,
                None,
            )
            .await?;
        // Who is joined decides who is in the call: once the member list is
        // in, the widget's view of the call is decided again.
        let mut watch = Watch::new(self, &room);
        watch.start().await;
        ready.notify_one();
        emitter.snap(&CallUpdate::Started {
            call_id: id.clone(),
        });

        let mut bridge = Bridge::new(&params.widget_id, room.room_id().as_str());
        loop {
            let look = bridge.next_look(now_ms());
            let out = tokio::select! {
                message = handle.recv() => match message {
                    Some(message) => self.passes(&room, &scope, &mut bridge, message).await,
                    None => return Err(BackendError::internal("the call's widget driver stopped")),
                },
                // Answers made here, final.
                message = answered.recv() => match message {
                    Some(message) => vec![Out::Widget(message)],
                    None => Vec::new(),
                },
                news = watch.next() => match news {
                    News::Listed => bridge.list_came(self.roster(&room).await.as_ref(), now_ms()),
                    News::Member => bridge.step(self.roster(&room).await.as_ref(), now_ms()),
                    // The account's place in it is checked below.
                    News::Room => Vec::new(),
                },
                _ = async {
                    match look {
                        Some(look) => matrix_sdk::sleep::sleep(look).await,
                        None => std::future::pending().await,
                    }
                } => bridge.step(self.roster(&room).await.as_ref(), now_ms()),
            };
            // A call ends with the account's place in its room, and nothing
            // of it reaches the widget or the driver after that.
            if !still_running(&self.calls.current, &id, &room, &place).await {
                return Err(BackendError::bad_request(
                    "the account is no longer in the call's room",
                ));
            }
            self.learn_callers(&room, bridge.lacking());
            for out in out {
                match out {
                    Out::Widget(message) => emitter.snap(&CallUpdate::ToWidget { message }),
                    Out::Driver(message) => {
                        handle.send(message);
                    }
                }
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
        // The widget's answers to notifications, the driver's or the
        // bridge's, are no one's to read.
        if call_bridge::answers_notification(&message) {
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
                    &call_members::devices_in(&room, &self.members_told)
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

    /// What becomes of a message of the driver (`call_bridge`): the call's
    /// record takes in what it says, and the bridge decides on it with the
    /// room's call as stored when it needs it.
    async fn passes(
        &self,
        room: &matrix_sdk::Room,
        scope: &Mutex<Scope>,
        bridge: &mut Bridge,
        message: String,
    ) -> Vec<Out> {
        // Nothing the widget cannot be checked for reaches it.
        let Ok(parsed) = serde_json::from_str::<Value>(&message) else {
            return Vec::new();
        };
        {
            let mut scope = scope.lock().unwrap();
            scope.told(&parsed);
            if parsed.get("api").and_then(Value::as_str) == Some("fromWidget")
                && parsed.get("response").is_some()
            {
                scope.answered(&parsed);
            }
        }
        let roster = if call_bridge::needs_roster(&parsed) {
            self.roster(room).await
        } else {
            None
        };
        bridge.driver_said(parsed, roster.as_ref(), now_ms())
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
            let asked = crate::util::send_logged(self.client.http_client().raw().get(&url));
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
        let members = self.members_now(&room).await.unwrap_or_default();
        let room_avatar = room.avatar_url();
        if !shown(
            &uri,
            room_avatar.as_deref(),
            members
                .iter()
                .filter(|m| matches!(m.membership, Membership::Joined | Membership::Invited))
                .map(|m| m.avatar_url.as_deref().map(Into::into)),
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
        let sent_with = self.client.access_token();
        let mut response = self.ask_for_thumbnail(mxc).await?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED
            && let Some(sent_with) = sent_with
            && super::auth::renew_token(&self.client, &sent_with).await
        {
            response = self.ask_for_thumbnail(mxc).await?;
        }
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

    async fn ask_for_thumbnail(&self, mxc: &MxcUri) -> Result<reqwest::Response> {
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
        crate::util::execute_logged(&self.client.http_client().raw(), request)
            .await
            .map_err(|e| crate::error::from_reqwest(&e))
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
    crate::util::from_json_slice(&bytes).ok()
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
use crate::util::{now_ms, read_capped};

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

impl Active {
    /// Reads the member events of `users`, who are in the room's call and not
    /// stored as joined. Not while the whole list is to come, which has them.
    fn learn_callers(self: &Arc<Self>, room: &matrix_sdk::Room, users: &BTreeSet<String>) {
        if !room.members_usable_since(0) {
            return;
        }
        for user in users {
            let Ok(user) = OwnedUserId::try_from(user.as_str()) else {
                continue;
            };
            if self.member_due(room, &user, MembersFor::Caller) {
                let (active, room) = (self.clone(), room.clone());
                spawn(async move {
                    active.load_member(&room, &user, MembersFor::Caller).await;
                });
            }
        }
    }

    /// The room's call as it is known, read once; none when the store cannot
    /// be read.
    async fn roster(&self, room: &matrix_sdk::Room) -> Option<Roster> {
        let state = call_members::call_state(room, &self.members_told).await;
        state
            .ok()
            .map(|state| Roster::new(state, room.are_members_synced()))
    }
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
    use futures_util::StreamExt;

    use super::*;

    #[test]
    fn only_a_join_is_a_place() {
        let id = || Some("$event".to_owned());
        assert_eq!(place_of(id(), Some(json!({ "membership": "join" }))), id());
        for membership in ["leave", "invite", "ban", "knock"] {
            assert_eq!(
                place_of(id(), Some(json!({ "membership": membership }))),
                None
            );
        }
        assert_eq!(place_of(id(), Some(json!({}))), None);
        assert_eq!(place_of(id(), None), None);
        assert_eq!(place_of(None, Some(json!({ "membership": "join" }))), None);
    }

    #[test]
    fn a_place_not_known_at_the_start_is_the_first_read_after() {
        let late = Place::new(None);
        assert!(late.is(None));
        // The account's own member event came in after the call started.
        assert!(late.is(join("$join")));
        assert!(late.is(join("$join")));
        // A leave and a join again since.
        assert!(!late.is(join("$again")));
        assert!(!late.is(None));

        let known = Place::new(join("$join"));
        assert!(known.is(join("$join")));
        assert!(!known.is(join("$again")));
        assert!(!known.is(None));
    }

    fn join(event_id: &str) -> Option<OwnJoin> {
        Some(OwnJoin {
            event_id: event_id.to_owned(),
            renames: false,
            replaces: None,
        })
    }

    /// A call goes on when the account changes its name or picture meanwhile.
    #[tokio::test]
    async fn a_new_name_is_the_same_place() {
        use matrix_sdk::{
            config::SyncSettings, ruma::room_id, test_utils::mocks::MatrixMockServer,
        };

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room_id = room_id!("!call:example.org");
        let me = client.user_id().unwrap().to_string();
        let room = crate::account::fake::sync_joined_room(&server, &client, room_id).await;
        let now = async |event_id: &str, unsigned: Value| {
            server
                .mock_sync()
                .ok_json(json!({
                    "next_batch": event_id,
                    "rooms": { "join": { room_id: { "timeline": { "events": [{
                        "type": "m.room.member", "state_key": me, "sender": me,
                        "event_id": event_id, "origin_server_ts": 1,
                        "content": { "membership": "join", "displayname": event_id },
                        "unsigned": unsigned,
                    }] } } } },
                }))
                .mock_once()
                .mount()
                .await;
            client.sync_once(SyncSettings::default()).await.unwrap();
            own_place(&room).await
        };
        let was = |membership: &str| json!({ "prev_content": { "membership": membership } });
        let place = Place::new(now("$join", was("invite")).await);
        assert!(place.is(now("$named", was("join")).await));
        let mut again = was("join");
        again["replaces_state"] = json!("$named");
        assert!(place.is(now("$renamed", again.clone()).await));
        // Not after a join that was not seen here, nor after a leave.
        again["replaces_state"] = json!("$rejoined");
        assert!(!place.is(now("$later", again).await));
        assert!(!place.is(now("$back", was("leave")).await));
    }

    /// Also when a sync brings a new name and a new picture at once, but not
    /// when the account left in between, or that cannot be told.
    #[tokio::test]
    async fn several_changes_at_once_are_the_same_place() {
        use matrix_sdk::{
            config::SyncSettings, ruma::room_id, test_utils::mocks::MatrixMockServer,
        };

        let changed = |id: &str, membership: &str, was: &str, replaces: &str| {
            json!({
                "type": "m.room.member", "event_id": id, "origin_server_ts": 1,
                "content": { "membership": membership, "displayname": id },
                "unsigned": {
                    "prev_content": { "membership": was }, "replaces_state": replaces,
                },
            })
        };
        let picture = |replaces: &str| changed("$picture", "join", "join", replaces);
        for (events, same) in [
            (
                vec![changed("$name", "join", "join", "$join"), picture("$name")],
                true,
            ),
            (
                vec![
                    changed("$name", "join", "join", "$join"),
                    changed("$other", "join", "join", "$name"),
                    picture("$other"),
                ],
                true,
            ),
            (
                vec![
                    changed("$left", "leave", "join", "$join"),
                    changed("$again", "join", "leave", "$left"),
                    picture("$again"),
                ],
                false,
            ),
            (vec![picture("$unheard")], false),
        ] {
            let server = MatrixMockServer::new().await;
            let client = server.client_builder().build().await;
            assert!(client.event_cache().is_some(), "the event cache is on");
            let room_id = room_id!("!call:example.org");
            let me = client.user_id().unwrap().to_string();
            let room = crate::account::fake::sync_joined_room(&server, &client, room_id).await;
            let sync = async |mut events: Vec<Value>| {
                for event in &mut events {
                    event["sender"] = json!(me);
                    event["state_key"] = json!(me);
                }
                server
                    .mock_sync()
                    .ok_json(json!({
                        "next_batch": events.last().unwrap()["event_id"],
                        "rooms": { "join": { room_id: { "timeline": { "events": events } } } },
                    }))
                    .mock_once()
                    .mount()
                    .await;
                client.sync_once(SyncSettings::default()).await.unwrap();
            };
            sync(vec![changed("$join", "join", "invite", "$invite")]).await;
            let place = Place::new(own_place(&room).await);
            assert!(place.holds(&room).await);
            sync(events.clone()).await;
            assert_eq!(place.holds(&room).await, same, "{events:?}");
            assert_eq!(place.holds(&room).await, same, "asked again: {events:?}");
        }
    }

    #[tokio::test]
    async fn who_gets_a_key_is_checked_again_once_the_room_or_the_call_changed() {
        use matrix_sdk::{
            config::SyncSettings, ruma::room_id, test_utils::mocks::MatrixMockServer,
        };

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room_id = room_id!("!room:example.org");
        let room = crate::account::fake::sync_joined_room(&server, &client, room_id).await;
        let (_driver, handle) = WidgetDriver::new(
            WidgetSettings::new("w".to_owned(), true, "https://call.example.org").unwrap(),
        );
        let calls = Arc::new(Mutex::new(Some(Running {
            id: "call".to_owned(),
            room_id: room_id.to_owned(),
            widget_id: "w".to_owned(),
            conn: Weak::new(),
            driver: Arc::new(handle),
            answers: mpsc::unbounded_channel().0,
            scope: Arc::default(),
            work: Work::new(),
            task: spawn(async {}),
        })));
        room.mark_members_synced();
        let told = MembersTold::default();
        let since_now = || unchanged(calls.clone(), "call".to_owned(), room.clone(), &told);

        let still = since_now();
        assert!(still());
        // Another room is no news of this one.
        let other = room_id!("!other:example.org");
        crate::account::fake::sync_joined_room(&server, &client, other).await;
        assert!(still());
        // Somebody leaves the call.
        let left = json!({
            "type": MEMBERSHIP,
            "sender": "@bob:example.org",
            "state_key": "_@bob:example.org_PHONE_m.call",
            "event_id": "$left",
            "origin_server_ts": 1,
            "content": {},
        });
        server
            .mock_sync()
            .ok_json(json!({
                "next_batch": "left",
                "rooms": { "join": { "!room:example.org": { "state": { "events": [left] } } } },
            }))
            .mock_once()
            .mount()
            .await;
        client.sync_once(SyncSettings::default()).await.unwrap();
        assert!(!still());

        // The member list lacks something: whether or not a sync is told of,
        // and also once it is all here again.
        let still = since_now();
        assert!(still());
        room.mark_members_missing();
        assert!(!still());

        room.mark_members_synced();
        let still = since_now();
        assert!(still());
        // The call ends.
        calls.lock().unwrap().take();
        assert!(!still());
    }

    /// A signed-in account in Ann's room whose homeserver gives `members` as
    /// the room's member list.
    async fn in_hall(
        members: impl Fn() -> (u16, Value) + Send + Sync + 'static,
    ) -> (
        crate::account::AccountBackend,
        Arc<Active>,
        std::path::PathBuf,
        crate::account::fake::Log,
        matrix_sdk::Room,
    ) {
        in_hall_told(members, || json!({})).await
    }

    /// The same, where [`hear`] is told `rooms`.
    async fn in_hall_told(
        members: impl Fn() -> (u16, Value) + Send + Sync + 'static,
        rooms: impl Fn() -> Value + Send + Sync + 'static,
    ) -> (
        crate::account::AccountBackend,
        Arc<Active>,
        std::path::PathBuf,
        crate::account::fake::Log,
        matrix_sdk::Room,
    ) {
        use crate::account::members_told::tests::{HALL, me};
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(move |received| {
            if received.method == "POST" && received.path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if let Some((_, user)) = received.path.split_once("/state/m.room.member/") {
                if user.contains("me:") || user.contains("me%3A") {
                    return Some((200, me()));
                }
                let of_theirs = |event: &&Value| {
                    let key = event["state_key"].as_str().unwrap();
                    user.replace("%40", "@").replace("%3A", ":") == key
                };
                let (_, list) = members();
                let found = list["chunk"].as_array()?.iter().find(of_theirs).cloned();
                found.map(|event| (200, event))
            } else if received.path.ends_with("/members") {
                Some(members())
            } else if received.body["conn_id"] == "told" {
                let lists = json!({ "all": { "count": 1 } });
                Some((200, json!({ "pos": "1", "lists": lists, "rooms": rooms() })))
            } else {
                None
            }
        })
        .await;
        let hall = matrix_sdk::ruma::RoomId::parse(HALL).unwrap();
        let room = active.client.join_room_by_id(&hall).await.expect("joined");
        // The account's own sync gets no answer here: that is an absence.
        active.sync.stop().await;
        matrix_sdk::sleep::sleep(std::time::Duration::from_millis(100)).await;
        hear(&active).await;
        (account, active, dir, log, room)
    }

    /// One sync that is answered, for all rooms.
    async fn hear(active: &Active) {
        use matrix_sdk::{SlidingSyncList, SlidingSyncMode};
        let list = SlidingSyncList::builder("all")
            .sync_mode(SlidingSyncMode::new_selective().range(0..=19));
        let sync = active.client.sliding_sync("told").unwrap().add_list(list);
        let sync = sync.build().await.unwrap();
        let answer = Box::pin(sync.sync()).next().await;
        answer.expect("an answer").expect("no error");
    }

    /// How often the whole member list was asked for.
    fn lists(log: &crate::account::fake::Log) -> usize {
        let log = log.lock().unwrap();
        log.iter().filter(|line| line.contains("/members")).count()
    }

    /// Longer than any test here runs, however busy the machine: where the wait
    /// for the sync is this long, only the sync ends it.
    const LONG: std::time::Duration = std::time::Duration::from_secs(600);

    /// The check of who may get a key, for a call running in `room`.
    async fn key_check(
        active: &Arc<Active>,
        room: &matrix_sdk::Room,
    ) -> matrix_sdk::widget::RecipientCheck {
        let (_driver, handle) = WidgetDriver::new(
            WidgetSettings::new("w".to_owned(), true, "https://call.example.org").unwrap(),
        );
        let calls = Arc::new(Mutex::new(Some(Running {
            id: "call".to_owned(),
            room_id: room.room_id().to_owned(),
            widget_id: "w".to_owned(),
            conn: Weak::new(),
            driver: Arc::new(handle),
            answers: mpsc::unbounded_channel().0,
            scope: Arc::default(),
            work: Work::new(),
            task: spawn(async {}),
        })));
        in_call_now(
            Arc::downgrade(active),
            room.clone(),
            calls,
            "call".to_owned(),
            Place::new(own_place(room).await),
        )
    }

    /// A key goes only to those the room's complete member list has: where the
    /// SDK says that something is missing, the list is asked for once before
    /// it, and without it no key goes out. And only while their membership in
    /// the call lasts.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_key_waits_for_the_whole_list_and_goes_to_no_one_who_is_out() {
        use crate::account::members_told::tests::{ANN, ann, in_call, me, sync, sync_now};
        let answer = Arc::new(Mutex::new((
            200,
            json!({ "chunk": [me(), ann("$ann", "Ann", "join", 1)] }),
        )));
        let (account, active, dir, log, room) = in_hall({
            let answer = answer.clone();
            move || answer.lock().unwrap().clone()
        })
        .await;
        let lists = || lists(&log);
        assert!(active.fetch_members(&room, MembersFor::Lacking).await);
        let check = key_check(&active, &room).await;
        let phone = || {
            vec![(
                OwnedUserId::try_from(ANN).unwrap(),
                OwnedDeviceId::from("PHONE"),
            )]
        };
        let fetched = lists();
        sync(&active, &[], &[in_call(3_600_000)], false).await;
        let checked = check(phone()).await.unwrap();
        assert_eq!(checked.devices, phone());
        assert!((checked.still)());
        assert_eq!(lists(), fetched, "the list was all here");

        // Somebody was removed, by the timeline alone: that is enough.
        let said = json!({
            "type": "m.room.message", "event_id": "$said", "sender": ANN,
            "origin_server_ts": 1, "content": { "msgtype": "m.text", "body": "x" },
        });
        sync(&active, &[said], &[], false).await;
        let checked = check(phone()).await.unwrap();
        assert_eq!(checked.devices, phone());
        let left = ann("$left", "Ann", "leave", 2);
        *answer.lock().unwrap() = (200, json!({ "chunk": [me(), left] }));
        sync_now(&active, std::slice::from_ref(&left), &[]).await;
        assert!(!(checked.still)());
        assert!(check(phone()).await.unwrap().devices.is_empty());
        assert_eq!(lists(), fetched);

        // An older sync wrote over what a newer list has.
        let stale = ann("$ann", "Ann", "join", 1);
        sync(&active, &[], &[stale], false).await;
        assert!(check(phone()).await.unwrap().devices.is_empty());
        assert_eq!(lists(), fetched + 1);

        // Back, and the membership in the call ends by itself.
        let back = ann("$back", "Ann", "join", 3);
        *answer.lock().unwrap() = (200, json!({ "chunk": [me(), back] }));
        sync(&active, &[], &[back, in_call(1_500)], false).await;
        let checked = check(phone()).await.unwrap();
        assert_eq!(checked.devices, phone());
        assert!((checked.still)());
        matrix_sdk::sleep::sleep(std::time::Duration::from_millis(1_600)).await;
        assert!(!(checked.still)());
        assert!(check(phone()).await.unwrap().devices.is_empty());

        // A part of the room was skipped, and the list cannot be read.
        *answer.lock().unwrap() = (500, json!({ "errcode": "M_UNKNOWN", "error": "no" }));
        let fetched = lists();
        sync(&active, &[], &[], true).await;
        assert!(check(phone()).await.is_err());
        assert_eq!(lists(), fetched + 1);

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// After an absence a key waits for the sync to tell who was removed
    /// meanwhile, and asks for the list only where it does not; without an
    /// absence it waits for nothing.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_key_after_an_absence_goes_to_no_one_removed_meanwhile() {
        use crate::account::members_told::tests::{ANN, HALL, ann, in_call, me, sync};
        use matrix_sdk::timeout::timeout;
        use std::time::Duration;
        const AT_ONCE: Duration = Duration::from_secs(60);
        let phone = || {
            let ann = OwnedUserId::try_from(ANN).unwrap();
            vec![(ann, OwnedDeviceId::from("PHONE"))]
        };
        for synced in [true, false] {
            let left = ann("$left", "Ann", "leave", 2);
            let members = json!({ "chunk": [me(), left] });
            let news = Arc::new(Mutex::new(json!({})));
            let rooms = news.clone();
            let (account, active, dir, log, room) = in_hall_told(
                move || (200, members.clone()),
                move || rooms.lock().unwrap().clone(),
            )
            .await;
            let here = ann("$ann", "Ann", "join", 1);
            sync(&active, &[], &[me(), here, in_call(3_600_000)], false).await;
            room.mark_members_synced();
            let check = key_check(&active, &room).await;
            active.client.set_news_wait_for_testing(LONG);
            let checked = timeout(check(phone()), AT_ONCE).await.expect("it waits");
            assert_eq!(checked.unwrap().devices, phone());
            assert_eq!(lists(&log), 0);

            active.client.was_away();
            *news.lock().unwrap() = json!({ HALL: { "required_state": [left] } });
            if !synced {
                let short = Duration::from_millis(500);
                active.client.set_news_wait_for_testing(short);
            }
            let mut checking = check(phone());
            if synced {
                let early = timeout(&mut checking, Duration::from_millis(500)).await;
                assert!(early.is_err(), "it does not wait");
                hear(&active).await;
            }
            let checked = timeout(checking, AT_ONCE).await.expect("it waits on");
            assert!(checked.unwrap().devices.is_empty(), "synced: {synced}");
            assert_eq!(lists(&log), usize::from(!synced));
            active.client.set_news_wait_for_testing(LONG);
            let checked = timeout(check(phone()), AT_ONCE).await.expect("it waits");
            assert!(checked.unwrap().devices.is_empty());
            assert_eq!(lists(&log), usize::from(!synced));

            account.shutdown().await;
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// While the homeserver refuses the list, a key after an absence goes as
    /// soon as the sync told of the room.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_key_after_an_absence_needs_no_list_once_the_sync_told() {
        use crate::account::members_told::tests::{ANN, ann, in_call, me, sync};
        let refused = Arc::new(Mutex::new(false));
        let (account, active, dir, log, room) = in_hall({
            let refused = refused.clone();
            move || match *refused.lock().unwrap() {
                true => (429, json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "no" })),
                false => {
                    let members = [me(), ann("$ann", "Ann", "join", 1)];
                    (200, json!({ "chunk": members }))
                }
            }
        })
        .await;
        sync(&active, &[], &[in_call(3_600_000)], false).await;
        assert!(active.fetch_members(&room, MembersFor::Key(0)).await);
        *refused.lock().unwrap() = true;
        let check = key_check(&active, &room).await;
        let ann = OwnedUserId::try_from(ANN).unwrap();
        let phone = vec![(ann, OwnedDeviceId::from("PHONE"))];
        active.client.was_away();
        assert!(check(phone.clone()).await.is_err());
        let fetched = lists(&log);
        hear(&active).await;
        assert_eq!(check(phone.clone()).await.unwrap().devices, phone);
        assert_eq!(lists(&log), fetched);

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A list that takes longer than the driver waits for an action is asked
    /// for once, and the key goes when it came: to those it has.
    /// `absence`: it was asked for before an absence already.
    async fn waits_for_a_slow_list(absence: bool) {
        use crate::account::members_told::tests::{ANN, ann, in_call, me, sync};
        use matrix_sdk::timeout::timeout;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::time::Duration;
        // How long the list takes, and how long the driver waits. Shorter with
        // two lists: the account's stopped sync is an absence too, later.
        let (slow, driver) = match absence {
            true => (Duration::from_secs(4), Duration::from_secs(3)),
            false => (Duration::from_secs(12), Duration::from_secs(9)),
        };
        // Whether Ann is still in the room.
        let here = Arc::new(Mutex::new(true));
        let asked = Arc::new(AtomicBool::new(false));
        let (account, active, dir, log, room) = in_hall({
            let (here, asked) = (here.clone(), asked.clone());
            move || {
                let ann = match *here.lock().unwrap() {
                    true => ann("$ann", "Ann", "join", 1),
                    false => ann("$left", "Ann", "leave", 2),
                };
                asked.store(true, Ordering::SeqCst);
                std::thread::sleep(slow);
                (200, json!({ "chunk": [me(), ann] }))
            }
        })
        .await;
        let ann_joined = ann("$ann", "Ann", "join", 1);
        sync(&active, &[], &[ann_joined, in_call(3_600_000)], true).await;
        let check = key_check(&active, &room).await;
        let mut watch = Watch::new(&active, &room);
        let ann = OwnedUserId::try_from(ANN).unwrap();
        let phone = vec![(ann, OwnedDeviceId::from("PHONE"))];
        if absence {
            let _under_way = watch.fetch(MembersFor::Lacking);
            while !asked.load(Ordering::SeqCst) {
                matrix_sdk::sleep::sleep(Duration::from_millis(10)).await;
            }
            active
                .client
                .set_news_wait_for_testing(Duration::from_millis(100));
            *here.lock().unwrap() = false;
            active.client.was_away();
        }
        // As the driver tries it, and the bridge again once a list came.
        let checked = loop {
            let trying = timeout(check(phone.clone()), driver).await;
            if let Some(checked) = trying.ok().and_then(|checked| checked.ok()) {
                break checked;
            }
            let listed = async { while watch.next().await != News::Listed {} };
            let listed = timeout(listed, Duration::from_secs(60)).await;
            listed.expect("no key went, and no list came");
        };
        assert_eq!(checked.devices.is_empty(), absence);
        assert_eq!(lists(&log), 1 + usize::from(absence));

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_key_waits_for_a_list_slower_than_the_driver() {
        waits_for_a_slow_list(false).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_key_goes_by_no_list_asked_for_before_an_absence() {
        waits_for_a_slow_list(true).await;
    }

    /// Where the sync skipped part of the room, only the member list tells who
    /// left it meanwhile or came: it is fetched once, however short ago the
    /// last one was, and the call goes by it.
    /// `before`: Ann's member event as known; `after`: as the list has it.
    async fn hears_of_a_gap(before: Option<Value>, after: Value, devices: usize) {
        use crate::account::members_told::tests::{in_call, me, sync};
        let known = before.clone().into_iter().chain([me()]).collect::<Vec<_>>();
        let members = Arc::new(Mutex::new(json!({ "chunk": known })));
        let (account, active, dir, log, room) = in_hall({
            let members = members.clone();
            move || (200, members.lock().unwrap().clone())
        })
        .await;
        let state: Vec<_> = before.into_iter().chain([in_call(3_600_000)]).collect();
        sync(&active, &[], &state, false).await;
        assert!(active.fetch_members(&room, MembersFor::Lacking).await);
        *members.lock().unwrap() = json!({ "chunk": [me(), after] });
        let in_it = async || active.roster(&room).await.unwrap().devices().len();
        assert_eq!(in_it().await, 1 - devices);

        let mut watch = Watch::new(&active, &room);
        let mut listed = async |within| {
            let listed = async { while watch.next().await != News::Listed {} };
            matrix_sdk::timeout::timeout(listed, std::time::Duration::from_secs(within))
                .await
                .is_ok()
        };
        assert!(!listed(1).await);
        assert_eq!(lists(&log), 1, "the list was all here");
        sync(&active, &[], &[], true).await;
        assert!(listed(60).await, "the list was not fetched");
        assert_eq!(in_it().await, devices);
        assert!(!listed(1).await);
        assert_eq!(lists(&log), 2);
        // Another right after waits.
        sync(&active, &[], &[], true).await;
        assert!(!listed(3).await);
        assert_eq!(lists(&log), 2);

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A call starts with the members stored, unless no list was fetched yet,
    /// or someone may have left since.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_call_starts_without_the_list_after_ordinary_joins() {
        use crate::account::members_told::tests::{ann, me, sync, sync_now};
        let (account, active, dir, log, room) = in_hall(|| (200, json!({ "chunk": [me()] }))).await;
        let start = async || Watch::new(&active, &room).start().await;
        // The sync did not tell of the room yet.
        start().await;
        assert_eq!(lists(&log), 1);
        sync_now(&active, &[], &[]).await;
        sync_now(&active, &[ann("$ann", "Ann", "join", 1)], &[]).await;
        room.mark_members_missing();
        active.client.was_away();
        start().await;
        assert_eq!(lists(&log), 1);
        sync(&active, &[], &[], true).await;
        start().await;
        assert_eq!(lists(&log), 2);

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_running_call_hears_who_left_in_a_gap() {
        use crate::account::members_told::tests::ann;
        let before = ann("$ann", "Ann", "join", 1);
        hears_of_a_gap(Some(before), ann("$left", "Ann", "leave", 2), 0).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_running_call_hears_who_came_in_a_gap() {
        use crate::account::members_told::tests::ann;
        hears_of_a_gap(None, ann("$ann", "Ann", "join", 1), 1).await;
    }

    /// Twenty people in a call, chatter in its room, people who leave the call
    /// and come back, each with new keys for the others: nothing of it asks
    /// for the member list. Nor do those who come to the room and to the call,
    /// also while the homeserver refuses the list: the others go on hearing
    /// each other, and who came gets a key too.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_call_with_ordinary_chatter_asks_for_no_list() {
        use crate::account::members_told::tests::{ann, in_call, me, sync, sync_now};
        let named = |event: Value, n: usize| -> Value {
            let event = event.to_string();
            let id = format!("\"event_id\":\"$n{n}-");
            let event = event.replace("@ann:", &format!("@p{n}:"));
            serde_json::from_str(&event.replace("\"event_id\":\"$", &id)).unwrap()
        };
        let joined = move |n| named(ann("$ann", "Ann", "join", 1), n);
        let everyone: Vec<_> = (0..20).map(joined).chain([me()]).collect();
        let members = Arc::new(Mutex::new(everyone.clone()));
        let refused = Arc::new(Mutex::new(false));
        let (account, active, dir, log, room) = in_hall({
            let (members, refused) = (members.clone(), refused.clone());
            move || {
                let status = if *refused.lock().unwrap() { 429 } else { 200 };
                (status, json!({ "chunk": *members.lock().unwrap() }))
            }
        })
        .await;
        let calling: Vec<_> = (0..20).map(|n| named(in_call(3_600_000), n)).collect();
        let state: Vec<_> = everyone.iter().chain(&calling).cloned().collect();
        sync(&active, &[], &state, false).await;
        assert!(active.fetch_members(&room, MembersFor::Lacking).await);
        assert_eq!(active.roster(&room).await.unwrap().devices().len(), 20);
        let mut watch = Watch::new(&active, &room);
        let watching = spawn(async move {
            loop {
                watch.next().await;
            }
        });

        let check = key_check(&active, &room).await;
        let phone = |n: usize| {
            let user = OwnedUserId::try_from(format!("@p{n}:example.org")).unwrap();
            (user, OwnedDeviceId::from("PHONE"))
        };
        let others = |without: Option<usize>| -> Vec<_> {
            (0..20).filter(|n| Some(*n) != without).map(phone).collect()
        };
        for (minute, call) in calling.iter().enumerate().take(10) {
            for second in 0..10 {
                let said = json!({
                    "type": "m.room.message", "event_id": format!("$said{minute}-{second}"),
                    "sender": format!("@p{second}:example.org"), "origin_server_ts": 5,
                    "content": { "msgtype": "m.text", "body": "x" },
                });
                sync(&active, &[said], &[joined(second)], false).await;
            }
            let mut left = call.clone();
            left["event_id"] = format!("$over{minute}").into();
            left["content"] = json!({});
            sync(&active, &[left.clone()], &[left], false).await;
            let checked = check(others(None)).await.unwrap();
            assert_eq!(checked.devices, others(Some(minute)));
            let mut back = call.clone();
            back["event_id"] = format!("$back{minute}").into();
            sync(&active, &[back.clone()], &[back], false).await;
            assert_eq!(check(others(None)).await.unwrap().devices, others(None));
        }
        assert_eq!(lists(&log), 1);

        *refused.lock().unwrap() = true;
        members.lock().unwrap().extend([joined(20), joined(21)]);
        let everyone = |last| (0..=last).map(phone).collect::<Vec<_>>();
        let with = |n: usize| named(in_call(3_600_000), n);
        sync_now(&active, &[joined(20)], &[joined(20), with(20)]).await;
        room.mark_members_missing();
        assert_eq!(check(everyone(20)).await.unwrap().devices, everyone(20));

        // By the timeline alone, as a homeserver may tell it.
        sync_now(&active, &[joined(21)], &[with(21)]).await;
        assert_eq!(check(everyone(21)).await.unwrap().devices, everyone(20));
        let mut bridge = Bridge::new("w", room.room_id().as_str());
        for _ in 0..3 {
            bridge.step(active.roster(&room).await.as_ref(), now_ms());
            active.learn_callers(&room, bridge.lacking());
            matrix_sdk::sleep::sleep(std::time::Duration::from_millis(300)).await;
        }
        assert_eq!(check(everyone(21)).await.unwrap().devices, everyone(21));
        assert!(bridge.lacking().is_empty());
        assert_eq!(lists(&log), 1);
        let single =
            |line: &&String| line.contains("/state/m.room.member/") && line.contains("p21");
        assert_eq!(log.lock().unwrap().iter().filter(single).count(), 1);

        let mut left = joined(21);
        left["event_id"] = "$left21".into();
        left["content"]["membership"] = "leave".into();
        sync_now(&active, &[left], &[]).await;
        assert_eq!(check(everyone(21)).await.unwrap().devices, everyone(20));
        assert_eq!(lists(&log), 1);

        watching.abort();
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// In a busy room the list is marked missing again while it is on its way:
    /// it will do for a key, unless the sync skipped something since it was
    /// asked for.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_key_goes_by_a_list_no_older_than_the_last_gap() {
        use crate::account::members_told::tests::{ANN, ann, in_call, me, sync};
        // What happens while each list is on its way: a gap, or less.
        let meanwhile = Arc::new(Mutex::new(std::collections::VecDeque::<bool>::new()));
        let hall = Arc::new(std::sync::OnceLock::<(Weak<Active>, matrix_sdk::Room)>::new());
        let (account, active, dir, log, room) = in_hall({
            let (meanwhile, hall) = (meanwhile.clone(), hall.clone());
            move || {
                let (active, room) = hall.get().unwrap();
                match meanwhile.lock().unwrap().pop_front() {
                    Some(true) => tokio::runtime::Handle::current().block_on(sync(
                        &active.upgrade().unwrap(),
                        &[],
                        &[],
                        true,
                    )),
                    Some(false) => room.mark_members_missing(),
                    None => {}
                }
                let members = [me(), ann("$ann", "Ann", "join", 1)];
                (200, json!({ "chunk": members }))
            }
        })
        .await;
        let _ = hall.set((Arc::downgrade(&active), room.clone()));
        let check = key_check(&active, &room).await;
        let phone = vec![(
            OwnedUserId::try_from(ANN).unwrap(),
            OwnedDeviceId::from("PHONE"),
        )];
        sync(&active, &[], &[in_call(3_600_000)], false).await;
        for (happens, goes) in [
            (&[false][..], true),
            (&[true, false], true),
            (&[true, true], false),
        ] {
            sync(&active, &[], &[], true).await;
            let fetched = lists(&log);
            meanwhile.lock().unwrap().extend(happens);
            let checked = check(phone.clone()).await;
            assert_eq!(checked.is_ok(), goes, "{happens:?}");
            if let Ok(checked) = checked {
                assert_eq!(checked.devices, phone);
                assert!((checked.still)());
            }
            assert_eq!(lists(&log), fetched + happens.len(), "{happens:?}");
        }

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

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

    #[test]
    fn an_answer_carries_the_request() {
        let request = json!({ "api": "fromWidget", "action": "x", "requestId": "1", "widgetId": "w", "data": {} });
        let answered: Value = serde_json::from_str(&answer(request, json!({ "a": 1 }))).unwrap();
        assert_eq!(answered["requestId"], "1");
        assert_eq!(answered["response"], json!({ "a": 1 }));
    }
}
