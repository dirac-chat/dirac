//! Fills in what a homeserver's sync leaves out.
//!
//! First, the SDK's set of joined rooms is kept equal to the homeserver's.
//!
//! Sliding sync tells a client that it left a room by sending the room once
//! more with the leave event. That signal can be lost: some servers never
//! send it (Continuwuity, after a kick or a ban), and Synapse drops it when
//! it resets a sliding sync session that was offline for long. The SDK then
//! lists rooms the account is no longer in, forever. So the backend asks the
//! homeserver:
//!
//! - about every room, after startup and from time to time
//!   (`reconcile_joined_rooms`): it compares with `GET /joined_rooms`, then
//!   asks about each room missing from that list on its own;
//! - about one joined room, when the homeserver refused something the account
//!   did there as if it were not in it (`check_in_background`), and when the
//!   UI asks (`room.checkMembership`, for the room on screen): `check_room`,
//!   by the same rules as a pass.
//!
//! A room the account is no longer in is recorded as a sync would have: left
//! or banned, with the account's own member event when the homeserver lets it
//! read that, and only if neither the sync nor this client changed the room
//! meanwhile. A refused read is evidence only with a list fetched after it
//! that lacks the room, and only when two checks in a row, at least
//! `Checks::apart` apart, found both (`Checks::doubt`). The other way round, a room this device has as left or banned
//! that the homeserver lists goes back to joined when the account's own member
//! event says so: that corrects a wrong mark as it corrects a join the sync
//! lost. Nothing but reads go to the homeserver: leaving through the SDK would
//! also leave the room's predecessors, which the account may still be in.
//!
//! The other gap filled here is the account's own membership of each room,
//! which some servers do not send; see `own_membership_task`.

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::Arc,
    time::Duration,
};

use dirac_protocol::BackendError;
use matrix_sdk::{
    Room, RoomState,
    reqwest::Method,
    ruma::{
        OwnedEventId, OwnedRoomId, RoomId,
        events::{AnySyncStateEvent, room::member::SyncRoomMemberEvent},
        serde::Raw,
        time::Instant,
    },
    send_queue::LocalEchoContent,
    sleep::sleep,
};
use matrix_sdk_base::{OwnMembership, QueueWedgeError};
use matrix_sdk_ui::{room_list_service::RoomListLoadingState, sync_service::State as SyncState};
use serde_json::Value;
use tokio::sync::broadcast::error::RecvError;

use super::Active;
use crate::error::{Context, Result};

/// How long after the room list loads the first comparison runs. Leaves that
/// the server does signal arrive within the first few sync responses.
const SETTLE: Duration = Duration::from_secs(20);
/// How often every room is compared after that. The room on screen, and a
/// room where the homeserver refuses what the account does, are checked on
/// their own and at once; this catches the others.
const INTERVAL: Duration = Duration::from_secs(5 * 60);
/// How long after a check of a room the next one may start, and so how far
/// apart two checks whose refusals hide it are (`Checks::doubt`).
const APART: Duration = Duration::from_secs(30);

/// What the checks of the account's membership keep between them, whatever
/// started them: the UI, a refused command, or a pass.
pub(crate) struct Checks {
    /// Rooms being checked now.
    running: HashSet<OwnedRoomId>,
    /// When the last check of each room began.
    last: HashMap<OwnedRoomId, Instant>,
    /// Until when the homeserver asked not to be asked, after it limited a
    /// read of the account's membership.
    limited_until: Option<Instant>,
    /// When a check first found each room refused and missing from a list
    /// fetched after the refusal, with no check since finding otherwise, and
    /// the room's own membership here at the time.
    doubted: HashMap<OwnedRoomId, Doubt>,
    /// How far apart two such findings must be to hide the room.
    pub(crate) apart: Duration,
}

/// A check of one room under way; the room may be checked again once it is
/// dropped and `Checks::apart` has passed since it began.
pub(crate) struct Slot<'a> {
    checks: &'a std::sync::Mutex<Checks>,
    room_id: OwnedRoomId,
    began: Instant,
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        self.checks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .running
            .remove(&self.room_id);
    }
}

/// A room found refused and missing from the list once.
struct Doubt {
    since: Instant,
    member_event_id: Option<OwnedEventId>,
    actions: u64,
}

impl Default for Checks {
    fn default() -> Self {
        Self {
            running: HashSet::new(),
            last: HashMap::new(),
            limited_until: None,
            doubted: HashMap::new(),
            apart: APART,
        }
    }
}

impl Checks {
    /// Starts a check of a room, and returns when it began: not while the
    /// account is offline or the homeserver limits these reads, nor while
    /// the room is being checked or within `apart` of its last check.
    fn begin(&mut self, room_id: &RoomId, offline: bool) -> Option<Instant> {
        let now = Instant::now();
        if offline
            || self.limited_until.is_some_and(|until| now < until)
            || self.running.contains(room_id)
            || self
                .last
                .get(room_id)
                .is_some_and(|last| now.duration_since(*last) < self.apart)
        {
            return None;
        }
        self.running.insert(room_id.to_owned());
        self.last.insert(room_id.to_owned(), now);
        Some(now)
    }

    /// Notes the delay a homeserver asked for after limiting a read, or
    /// `apart` when it named none.
    fn limited(&mut self, error: &BackendError) {
        let Some(matrix) = &error.matrix else {
            return;
        };
        if matrix.status != 429 && matrix.errcode != "M_LIMIT_EXCEEDED" {
            return;
        }
        let wait = matrix
            .retry_after_ms
            .map_or(self.apart, |ms| Duration::from_millis(ms.into()));
        let until = Instant::now() + wait;
        if self.limited_until.is_none_or(|known| known < until) {
            self.limited_until = Some(until);
        }
    }

    /// Whether the homeserver asked, for now, not to be asked.
    fn is_limited(&self) -> bool {
        self.limited_until
            .is_some_and(|until| Instant::now() < until)
    }

    /// Notes that a check that began at `began` found the room refused and
    /// missing from a list fetched after the refusal, with `own` and `actions`
    /// as the room's membership here when it began. Returns whether an
    /// earlier check, begun at least `apart` before, found the same of the
    /// same membership and nothing since found otherwise: one refusal can be
    /// a homeserver restarting or a worker behind, two that far apart are
    /// taken as the account being out of the room.
    fn doubt(
        &mut self,
        room_id: &RoomId,
        began: Instant,
        own: &OwnMembership,
        actions: u64,
    ) -> bool {
        let same = |first: &Doubt| {
            first.member_event_id == own.member_event_id && first.actions == actions
        };
        match self.doubted.get(room_id) {
            Some(first) if same(first) && began.duration_since(first.since) >= self.apart => {
                self.doubted.remove(room_id);
                true
            }
            Some(first) if same(first) => false,
            _ => {
                self.doubted.insert(
                    room_id.to_owned(),
                    Doubt {
                        since: began,
                        member_event_id: own.member_event_id.clone(),
                        actions,
                    },
                );
                false
            }
        }
    }

    /// Notes that a check found something other than a refusal confirmed
    /// by the list: the next refusal starts over.
    fn trust(&mut self, room_id: &RoomId) {
        self.doubted.remove(room_id);
    }
}

/// What the homeserver said of the account's membership of a room. Each
/// carries the account's own member event, when the homeserver sent it whole.
#[derive(Debug, PartialEq)]
enum Said {
    Joined(Option<Value>),
    Left(Option<Value>),
    Banned(Option<Value>),
    /// Invited or knocking again: the sync brings that.
    Other,
}

/// The answer to one room's question.
#[derive(Debug, PartialEq)]
enum Asked {
    Said(Said),
    /// Refused as if the account were not in the room (403 or 404), or a
    /// leave or ban answered without the event (a homeserver that ignores
    /// `format=event`): either may mean that the account is out, and only a
    /// list of joined rooms fetched after it, lacking the room in two checks
    /// in a row (`Checks::doubt`), can confirm that.
    Refused,
    /// An answer that is no evidence: no membership, or not the account's
    /// own member event for this room.
    Nothing,
}

/// What one pass did.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Pass {
    /// Rooms recorded as left or banned.
    pub marked: usize,
    /// Rooms this device had as left or banned, back to joined.
    pub restored: usize,
}

/// One segment of a URL path, with everything but unreserved characters
/// percent-encoded.
fn segment(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Reads the answer to `GET /rooms/{id}/state/m.room.member/{own ID}`, asked
/// with `format=event`. A whole event counts only when it is the account's
/// own member event for this room and reads as one; a homeserver that keeps
/// to the older spec answers with the content alone, which counts without
/// an event.
fn said(answer: &Value, room_id: &RoomId, user_id: &str) -> Option<Said> {
    let whole = ["type", "state_key", "event_id", "sender", "content"]
        .iter()
        .any(|key| answer.get(key).is_some());
    let (content, event) = if whole {
        let own = answer["type"] == "m.room.member"
            && answer["state_key"] == user_id
            && answer["event_id"].is_string()
            && answer
                .get("room_id")
                .is_none_or(|id| id.as_str() == Some(room_id.as_str()))
            && serde_json::from_value::<SyncRoomMemberEvent>(answer.clone()).is_ok();
        if !own {
            return None;
        }
        (&answer["content"], Some(answer.clone()))
    } else {
        (answer, None)
    };
    Some(match content.get("membership")?.as_str()? {
        "join" => Said::Joined(event),
        "leave" => Said::Left(event),
        "ban" => Said::Banned(event),
        _ => Said::Other,
    })
}

/// Whether an error ends the pass: the homeserver asked to be left alone for
/// a while, or did not take the access token (the next pass uses the token
/// the session has by then).
fn ends_pass(error: &BackendError) -> bool {
    error
        .matrix
        .as_ref()
        .is_some_and(|m| m.status == 429 || m.status == 401 || m.errcode == "M_LIMIT_EXCEEDED")
}

/// Whether a refusal by the homeserver may mean that the account is not in
/// the room it asked about. Every test homeserver answers a request in a room
/// the account was removed from with `M_FORBIDDEN`, each in its own words. It
/// only starts a check, which needs its own evidence.
pub(crate) fn may_mean_removed(error: &BackendError) -> bool {
    error
        .matrix
        .as_ref()
        .is_some_and(|m| m.errcode == "M_FORBIDDEN")
}

/// The room a command is about, for the commands whose refusal may mean that
/// the account was removed from it.
pub(crate) fn room_of(request: &dirac_protocol::Request) -> Option<OwnedRoomId> {
    use dirac_protocol::Request as R;
    let room_id = match request {
        R::TimelinePaginate(p) => &p.room_id,
        R::TimelineSend(p) => &p.room_id,
        R::TimelineSendAttachment(p) => &p.room_id,
        R::TimelineEdit(p) => &p.room_id,
        R::TimelineRedact(p) => &p.room_id,
        R::TimelineReact(p) => &p.room_id,
        R::TimelineRetry(p) => &p.room_id,
        R::TimelineMarkRead(p) => &p.room_id,
        R::RoomInvite(p) | R::RoomKick(p) | R::RoomBan(p) | R::RoomUnban(p) => &p.room_id,
        R::RoomSetState(p) => &p.room_id,
        R::RoomGetState(p) => &p.room_id,
        R::RoomSetTyping(p) => &p.room_id,
        R::RoomMarkRead(p) => &p.room_id,
        R::RawRequest(p) => return room_in_path(&p.path),
        _ => return None,
    };
    OwnedRoomId::try_from(room_id.as_str()).ok()
}

/// The room of a client-server API path under `/rooms/{roomId}/`.
fn room_in_path(path: &str) -> Option<OwnedRoomId> {
    let mut segments = path.split('/');
    segments.find(|segment| *segment == "rooms")?;
    let encoded = segments.next()?;
    let mut bytes = Vec::with_capacity(encoded.len());
    let mut rest = encoded.as_bytes();
    while let Some((&first, tail)) = rest.split_first() {
        if first == b'%'
            && let Some(hex) = tail.get(..2)
            && let Ok(byte) = u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16)
        {
            bytes.push(byte);
            rest = &tail[2..];
        } else {
            bytes.push(first);
            rest = tail;
        }
    }
    OwnedRoomId::try_from(String::from_utf8(bytes).ok()?).ok()
}

impl Active {
    /// Asks the homeserver about the account's membership of one room.
    async fn ask_membership(&self, room_id: &RoomId) -> Result<Asked> {
        // One small state event. Synapse lets an account read it after a
        // kick, Tuwunel also after a ban.
        let path = format!(
            "/_matrix/client/v3/rooms/{}/state/m.room.member/{}",
            segment(room_id.as_str()),
            segment(self.user_id.as_str()),
        );
        let query = [("format".to_owned(), "event".to_owned())];
        match self.send_raw(Method::GET, &path, Some(&query), None).await {
            Ok(answer) => Ok(match said(&answer, room_id, self.user_id.as_str()) {
                // Content alone is not the account's own event: anyone, or
                // anything in between, could have written it.
                Some(Said::Left(None) | Said::Banned(None)) => Asked::Refused,
                Some(said) => Asked::Said(said),
                None => Asked::Nothing,
            }),
            // Synapse after a ban, Continuwuity after either, as the account
            // is not in the room; but also a room the homeserver has not
            // caught up with yet.
            Err(error)
                if error
                    .matrix
                    .as_ref()
                    .is_some_and(|m| m.status == 403 || m.status == 404) =>
            {
                Ok(Asked::Refused)
            }
            Err(error) => {
                self.checks().limited(&error);
                Err(error)
            }
        }
    }

    async fn joined_on_server(&self) -> Result<BTreeSet<OwnedRoomId>> {
        let answer = self
            .send_raw(Method::GET, "/_matrix/client/v3/joined_rooms", None, None)
            .await
            .inspect_err(|error| self.checks().limited(error))?;
        // One entry that is not a room ID, and the list as a whole is not
        // trusted: a room missing from it would count as left.
        let unreadable = || BackendError::internal("the list of joined rooms could not be read");
        answer
            .get("joined_rooms")
            .and_then(Value::as_array)
            .ok_or_else(unreadable)?
            .iter()
            .map(|id| {
                id.as_str()
                    .and_then(|id| OwnedRoomId::try_from(id).ok())
                    .ok_or_else(unreadable)
            })
            .collect()
    }

    /// Notes that this client is changing, or changed, its own membership
    /// of a room, before and after the change.
    pub(crate) fn note_membership_action(&self, room_id: &RoomId) {
        let mut actions = self
            .membership_actions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *actions.entry(room_id.to_owned()).or_default() += 1;
    }

    fn checks(&self) -> std::sync::MutexGuard<'_, Checks> {
        self.membership_checks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Whether the sync has lost the homeserver.
    fn offline(&self) -> bool {
        matches!(self.sync.state().get(), SyncState::Offline)
    }

    /// Starts a check of a room, if one may start now (`Checks::begin`).
    fn begin_check(&self, room_id: &RoomId) -> Option<Slot<'_>> {
        let offline = self.offline();
        let began = self.checks().begin(room_id, offline)?;
        Some(Slot {
            checks: &self.membership_checks,
            room_id: room_id.to_owned(),
            began,
        })
    }

    fn membership_actions(&self, room_id: &RoomId) -> u64 {
        let actions = self
            .membership_actions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        actions.get(room_id).copied().unwrap_or(0)
    }

    /// Records the account's membership of a room as the homeserver said it,
    /// with the account's own member event if there is one, in one write
    /// under the lock the sync writes under, and only if the room's own
    /// membership is still `own`, what this pass read before asking, and this
    /// client has not joined, left or forgotten the room since the pass's
    /// snapshot (`actions`).
    async fn record(
        &self,
        room: &Room,
        own: &OwnMembership,
        actions: u64,
        state: RoomState,
        event: Option<Value>,
    ) -> Result<bool> {
        let event = event
            .map(|event| {
                serde_json::value::to_raw_value(&event).map(Raw::<AnySyncStateEvent>::from_json)
            })
            .transpose()
            .context("reading the member event")?;
        let changed = room
            .set_own_membership_if_unchanged(own, state, event, || {
                self.membership_actions(room.room_id()) == actions
            })
            .await
            .context("recording the room's membership")?;
        if changed {
            tracing::info!(room = %room.room_id(), ?state, "recorded the account's membership");
            self.search_membership_recorded(room.room_id().as_str(), state == RoomState::Joined)
                .await;
        }
        Ok(changed)
    }

    /// Sends again what the room's queue gave up on while this device had the
    /// room as left: a send first checks that the room is joined, and a
    /// failed check stops the request for good, and every request queued in
    /// the room after it. Requests stopped for any other reason stay so.
    async fn resend_after_restore(&self, room: &Room) {
        let echoes = match room.send_queue().subscribe().await {
            Ok((echoes, _)) => echoes,
            Err(error) => {
                tracing::debug!(room = %room.room_id(), %error, "could not read the room's queue");
                return;
            }
        };
        for echo in echoes {
            if let LocalEchoContent::Event {
                send_handle,
                send_error: Some(QueueWedgeError::GenericApiError { msg }),
                ..
            } = echo.content
                && msg.starts_with("wrong room state")
                && let Err(error) = send_handle.unwedge().await
            {
                tracing::debug!(room = %room.room_id(), %error, "could not send a stopped message again");
            }
        }
    }

    /// Compares this device's rooms with the homeserver, in two directions,
    /// each acting only on the account's own member event read from the
    /// homeserver (or, for a leave, a refusal confirmed by the list):
    ///
    /// - a room joined here and missing from the homeserver's list becomes
    ///   left or banned when that event says so, or left when it may not be
    ///   read and a list fetched after the refusal still lacks the room, the
    ///   second time running that a check finds that (`Checks::doubt`);
    /// - a room left or banned here and on the homeserver's list becomes
    ///   joined when that event, whole and valid, says join.
    ///
    /// Ends early, with the error, when the homeserver limits it, does not
    /// take the access token, or a list cannot be had or read; what it
    /// recorded until then stays. Does nothing while the account is offline
    /// or the homeserver limits these reads, and leaves out a room that is
    /// being checked or was checked a moment ago (`Checks::begin`).
    pub(crate) async fn reconcile_joined_rooms(&self) -> Result<Pass> {
        if self.offline() || self.checks().is_limited() {
            return Ok(Pass::default());
        }
        // This device's rooms first: a room joined after the homeserver
        // answered would otherwise look stale. A room whose state changes
        // after this is not changed by this pass.
        let rooms: Vec<(Room, RoomState, u64)> = self
            .client
            .rooms()
            .into_iter()
            .filter(|room| {
                matches!(
                    room.state(),
                    RoomState::Joined | RoomState::Left | RoomState::Banned
                )
            })
            .map(|room| {
                let state = room.state();
                let actions = self.membership_actions(room.room_id());
                (room, state, actions)
            })
            .collect();

        let server = self.joined_on_server().await?;
        let mut pass = Pass::default();
        let mut refused = Vec::new();
        for (room, state, actions) in &rooms {
            let joined = *state == RoomState::Joined;
            if joined == server.contains(room.room_id()) {
                if joined {
                    self.checks().trust(room.room_id());
                }
                continue;
            }
            let own = match room.own_membership().await {
                Ok(own) if own.state == *state => own,
                Ok(_) => continue,
                Err(error) => {
                    tracing::warn!(room = %room.room_id(), %error, "could not read the room's membership");
                    continue;
                }
            };
            // A room being checked, or checked a moment ago, waits for the
            // next pass.
            let Some(slot) = self.begin_check(room.room_id()) else {
                continue;
            };
            // Each room is confirmed on its own: the list alone can be out of
            // date by the time it is read.
            let asked = match self.ask_membership(room.room_id()).await {
                Ok(asked) => asked,
                Err(error) if ends_pass(&error) => return Err(error),
                Err(error) => {
                    tracing::warn!(room = %room.room_id(), %error.message, "could not ask about the room's membership");
                    continue;
                }
            };
            if joined && asked != Asked::Refused {
                self.checks().trust(room.room_id());
            }
            let change = match (joined, asked) {
                (true, Asked::Said(Said::Left(event))) => Some((RoomState::Left, event)),
                (true, Asked::Said(Said::Banned(event))) => Some((RoomState::Banned, event)),
                (true, Asked::Refused) => {
                    refused.push((room, own, *actions, slot));
                    continue;
                }
                // Only the account's whole, valid join event brings a room
                // back: not a refusal, an invite, an answer without the event,
                // nor the list alone.
                (false, Asked::Said(Said::Joined(Some(event)))) => {
                    Some((RoomState::Joined, Some(event)))
                }
                _ => None,
            };
            let Some((new_state, event)) = change else {
                continue;
            };
            match self.record(room, &own, *actions, new_state, event).await {
                Ok(false) => {}
                Ok(true) if new_state == RoomState::Joined => {
                    pass.restored += 1;
                    self.resend_after_restore(room).await;
                }
                Ok(true) => pass.marked += 1,
                Err(error) => {
                    tracing::warn!(room = %room.room_id(), %error.message, "could not record the room's membership")
                }
            }
        }

        if !refused.is_empty() {
            // One list, fetched after the last refusal, confirms them all.
            let confirm = self.joined_on_server().await?;
            for (room, own, actions, slot) in refused {
                if confirm.contains(room.room_id()) {
                    self.checks().trust(room.room_id());
                    continue;
                }
                if !self
                    .checks()
                    .doubt(room.room_id(), slot.began, &own, actions)
                {
                    continue;
                }
                match self
                    .record(room, &own, actions, RoomState::Left, None)
                    .await
                {
                    Ok(changed) => pass.marked += usize::from(changed),
                    Err(error) => {
                        tracing::warn!(room = %room.room_id(), %error.message, "could not record the room's membership")
                    }
                }
            }
        }
        Ok(pass)
    }

    /// Checks one room this device has as joined, by the rules of a pass:
    /// recorded as left or banned when the account's own member event,
    /// validated as in a pass, says so, or as left when that read is refused
    /// and a list of joined rooms fetched after the refusal lacks the room,
    /// the second time running that a check finds that (`Checks::doubt`).
    /// Nothing else changes the room, a sync or a join, leave or forget by
    /// this client since the check began keeps it as they left it, and it
    /// never brings a room back (that needs the list; the pass does it).
    /// Asks nothing when a check may not start (`Checks::begin`). Returns
    /// whether it recorded a change.
    pub(crate) async fn check_room(&self, room_id: &RoomId) -> Result<bool> {
        let Some(room) = self.client.get_room(room_id) else {
            return Ok(false);
        };
        let actions = self.membership_actions(room_id);
        if room.state() != RoomState::Joined {
            return Ok(false);
        }
        let own = room
            .own_membership()
            .await
            .context("reading the room's membership")?;
        if own.state != RoomState::Joined {
            return Ok(false);
        }
        let Some(slot) = self.begin_check(room_id) else {
            return Ok(false);
        };
        let asked = self.ask_membership(room_id).await?;
        if asked != Asked::Refused {
            self.checks().trust(room_id);
        }
        let (state, event) = match asked {
            Asked::Said(Said::Left(event)) => (RoomState::Left, event),
            Asked::Said(Said::Banned(event)) => (RoomState::Banned, event),
            Asked::Refused => {
                if self.joined_on_server().await?.contains(room_id) {
                    self.checks().trust(room_id);
                    return Ok(false);
                }
                if !self.checks().doubt(room_id, slot.began, &own, actions) {
                    return Ok(false);
                }
                (RoomState::Left, None)
            }
            Asked::Said(_) | Asked::Nothing => return Ok(false),
        };
        self.record(&room, &own, actions, state, event).await
    }

    /// Checks one room in the background, after the homeserver refused
    /// something the account did in it in a way that may mean the account is
    /// no longer in it, as `check_room` does: the homeserver refuses the
    /// account what it may not do too, so this asks at most once per
    /// `Checks::apart` for a room.
    pub(crate) fn check_in_background(self: &Arc<Self>, room_id: &RoomId) {
        let active = self.clone();
        let room_id = room_id.to_owned();
        drop(matrix_sdk::executor::spawn(async move {
            if let Err(error) = active.check_room(&room_id).await {
                tracing::debug!(room = %room_id, %error.message, "could not check the room's membership");
            }
        }));
    }
}

pub(super) async fn reconcile_task(active: Arc<Active>) {
    let mut loading = active.room_list.loading_state();
    while !matches!(loading.get(), RoomListLoadingState::Loaded { .. }) {
        if loading.next().await.is_none() {
            return;
        }
    }
    sleep(SETTLE).await;
    loop {
        let wait = match active.reconcile_joined_rooms().await {
            Ok(pass) => {
                if pass != Pass::default() {
                    tracing::info!(?pass, "compared joined rooms with the homeserver");
                }
                INTERVAL
            }
            Err(error) => {
                tracing::debug!(%error.message, "could not compare joined rooms with the homeserver");
                // The next interval, or the homeserver's delay if longer.
                let asked = error.matrix.and_then(|m| m.retry_after_ms).unwrap_or(0);
                INTERVAL.max(Duration::from_millis(asked.into()))
            }
        };
        sleep(wait).await;
    }
}

impl Active {
    /// Fetches the member list of a room that does not know the account's
    /// own membership.
    async fn ensure_own_membership(&self, room: &Room) {
        if matches!(room.get_member_no_sync(&self.user_id).await, Ok(Some(_))) {
            return;
        }
        room.mark_members_missing();
        if let Err(error) = room.sync_members().await {
            tracing::debug!(room = %room.room_id(), %error, "could not fetch the member list");
        }
    }
}

/// Makes sure every joined room knows the account's own membership.
///
/// The SDK works out what to notify about from the push rules, and those
/// read the account's display name in the room. A homeserver that does not
/// send member state with the sync leaves it unknown, and such a room would
/// never notify. Fetching the member list fills it in, once: it is stored.
pub(super) async fn own_membership_task(active: Arc<Active>) {
    let mut loading = active.room_list.loading_state();
    while !matches!(loading.get(), RoomListLoadingState::Loaded { .. }) {
        if loading.next().await.is_none() {
            return;
        }
    }

    let mut updates = active.client.subscribe_to_all_room_updates();
    loop {
        // Every room first, and again after falling behind the updates.
        for room in active.client.joined_rooms() {
            active.ensure_own_membership(&room).await;
        }
        loop {
            match updates.recv().await {
                Ok(updates) => {
                    for room_id in updates.joined.keys() {
                        if let Some(room) = active.client.get_room(room_id) {
                            active.ensure_own_membership(&room).await;
                        }
                    }
                }
                Err(RecvError::Lagged(_)) => break,
                Err(RecvError::Closed) => return,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{
        path::PathBuf,
        sync::{
            Condvar, Mutex,
            atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst},
        },
    };

    use dirac_protocol::{
        RawRequestParams,
        rooms::{JoinParams, RoomParams, TypingParams},
        search::PickRoomParams,
    };
    use matrix_sdk::{
        StateChanges,
        ruma::events::room::{member::MembershipState, message::RoomMessageEventContent},
    };
    use matrix_sdk_base::RoomInfoNotableUpdateReasons;
    use serde_json::json;

    use super::*;
    use crate::account::{
        auth::tests::signed_in,
        fake::{Log, Received},
    };

    const HALL: &str = "!hall:example.org";
    const YARD: &str = "!yard:example.org";
    const OLD: &str = "!old:example.org";
    const ME: &str = "@me:example.org";

    /// The short name of a test room in a request path.
    fn name_in(path: &str) -> Option<&'static str> {
        ["hall", "yard", "old"].into_iter().find(|name| {
            path.contains(&format!("%21{name}%3A")) || path.contains(&format!("!{name}:"))
        })
    }

    fn member(room: &str, membership: &str, event_id: &str) -> Value {
        json!({
            "type": "m.room.member",
            "state_key": ME,
            "sender": "@boss:example.org",
            "event_id": event_id,
            "origin_server_ts": 5,
            "room_id": room,
            "content": { "membership": membership, "reason": "spam" },
        })
    }

    fn refused(status: u16) -> (u16, Value) {
        let errcode = if status == 404 {
            "M_NOT_FOUND"
        } else {
            "M_FORBIDDEN"
        };
        (
            status,
            json!({ "errcode": errcode, "error": "You are not in this room." }),
        )
    }

    fn listing(rooms: &[&str]) -> (u16, Value) {
        (200, json!({ "joined_rooms": rooms }))
    }

    /// Holds a request on the fake homeserver until the test lets it go.
    #[derive(Default)]
    struct Gate {
        reached: AtomicBool,
        open: Mutex<bool>,
        opened: Condvar,
    }

    impl Gate {
        fn hold(&self) {
            self.reached.store(true, SeqCst);
            let open = self.open.lock().unwrap();
            let _ = self
                .opened
                .wait_timeout_while(open, Duration::from_secs(10), |open| !*open)
                .unwrap();
        }

        async fn reached(&self) {
            for _ in 0..400 {
                if self.reached.load(SeqCst) {
                    return;
                }
                sleep(Duration::from_millis(25)).await;
            }
            panic!("the request never came");
        }

        fn open(&self) {
            *self.open.lock().unwrap() = true;
            self.opened.notify_all();
        }
    }

    /// The requests the client sends on its own whatever this module does:
    /// the sliding sync, the query for other devices' keys (a read sent as
    /// POST), and the upload of this device's own keys after signing in.
    fn upkeep(method: &str, path: &str) -> bool {
        method == "POST"
            && matches!(
                path,
                "/_matrix/client/unstable/org.matrix.simplified_msc3575/sync"
                    | "/_matrix/client/v3/keys/query"
                    | "/_matrix/client/v3/keys/upload"
            )
    }

    struct Fixture {
        account: crate::AccountBackend,
        active: Arc<Active>,
        dir: PathBuf,
        log: Log,
    }

    impl Fixture {
        fn room(&self, id: &str) -> Room {
            self.active
                .client
                .get_room(&RoomId::parse(id).unwrap())
                .unwrap()
        }

        /// What the account asked since the setup: "joined_rooms", "state
        /// <room>" for its own member event (asked with `format=event`), and
        /// every request but a read, the sync or a key query, as it was sent.
        fn asked(&self) -> Vec<String> {
            self.log
                .lock()
                .unwrap()
                .iter()
                .filter_map(|line| {
                    let (method, target) = line.split_once(' ')?;
                    let path = target.split('?').next()?;
                    if upkeep(method, path) {
                        return None;
                    }
                    if method != "GET" {
                        return Some(line.clone());
                    }
                    if path == "/_matrix/client/v3/joined_rooms" {
                        return Some("joined_rooms".to_owned());
                    }
                    if path.contains("/state/m.room.member/") {
                        let form = if target.ends_with("?format=event") {
                            ""
                        } else {
                            " without format=event"
                        };
                        return Some(format!("state {}{form}", name_in(path).unwrap_or("?")));
                    }
                    None
                })
                .collect()
        }

        /// Whether nothing but reads went out since the setup, the client's
        /// own upkeep aside.
        fn only_reads(&self) -> bool {
            self.log.lock().unwrap().iter().all(|line| {
                let (method, target) = line.split_once(' ').unwrap();
                method == "GET" || upkeep(method, target.split('?').next().unwrap())
            })
        }

        async fn own_event_id(&self, id: &str) -> Option<String> {
            self.room(id)
                .own_membership()
                .await
                .unwrap()
                .member_event_id
                .map(|id| id.to_string())
        }

        async fn end(self) {
            self.account.shutdown().await;
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// An account in `rooms`, on a homeserver that answers the account's
    /// member state in a room with `state(name)` and its `n`th list of
    /// joined rooms with `joined(n)`.
    async fn account_in(
        rooms: &[&str],
        state: impl Fn(&str) -> (u16, Value) + Send + Sync + 'static,
        joined: impl Fn(usize) -> (u16, Value) + Send + Sync + 'static,
    ) -> Fixture {
        let lists = AtomicUsize::new(0);
        // The rooms are joined first. After a join the SDK asks for the
        // account's own member event, to learn whose invite it accepted;
        // those reads are not the test's, and find no member event.
        let joining = Arc::new(AtomicBool::new(true));
        let joined_all = joining.clone();
        let (account, active, dir, log) = signed_in(move |received: &Received| {
            let path = received.path.as_str();
            Some(
                if received.method == "POST" && (path.ends_with("/join") || path.contains("/join/"))
                {
                    (
                        200,
                        json!({ "room_id": format!("!{}:example.org", name_in(path)?) }),
                    )
                } else if path.contains("/state/m.room.member/") {
                    if joining.load(SeqCst) {
                        refused(404)
                    } else {
                        state(name_in(path)?)
                    }
                } else if path.contains("/state/m.room.encryption") {
                    (
                        404,
                        json!({ "errcode": "M_NOT_FOUND", "error": "not encrypted" }),
                    )
                } else if received.method == "PUT" && path.contains("/send/") {
                    (200, json!({ "event_id": "$sent" }))
                } else if received.method == "POST"
                    && (path.ends_with("/leave") || path.ends_with("/forget"))
                {
                    (200, json!({}))
                } else if path == "/_matrix/client/v3/joined_rooms" {
                    joined(lists.fetch_add(1, SeqCst))
                } else if path.contains("/typing/") {
                    refused(403)
                } else {
                    return None;
                },
            )
        })
        .await;
        for id in rooms {
            active
                .client
                .join_room_by_id(&RoomId::parse(*id).unwrap())
                .await
                .expect("joined");
        }
        joined_all.store(false, SeqCst);
        // The sync has nothing to sync here; failing, it would take the
        // account offline and back every moment.
        assert!(crate::account::stop_sync(&active.sync).await);
        log.lock().unwrap().clear();
        active.membership_checks.lock().unwrap().apart = APART_HERE;
        Fixture {
            account,
            active,
            dir,
            log,
        }
    }

    /// How far apart two refusals must be to hide a room, in these tests.
    const APART_HERE: Duration = Duration::from_millis(500);

    /// Waits until a refusal found now may confirm one found before.
    async fn apart() {
        sleep(APART_HERE + Duration::from_millis(50)).await;
    }

    fn marked(n: usize) -> Pass {
        Pass {
            marked: n,
            restored: 0,
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_ban_the_sync_never_brought_is_recorded_with_its_event() {
        let f = account_in(
            &[HALL],
            |_| (200, member(HALL, "ban", "$ban")),
            |_| listing(&[]),
        )
        .await;
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(1));
        let room = f.room(HALL);
        assert_eq!(room.state(), RoomState::Banned);
        // Who banned the account, and why, as a sync would have stored it.
        let me = room
            .get_member_no_sync(&f.active.user_id)
            .await
            .unwrap()
            .expect("the account's member event");
        assert_eq!(*me.membership(), MembershipState::Ban);
        assert_eq!(me.event().reason(), Some("spam"));
        assert_eq!(me.event().sender(), "@boss:example.org");
        assert_eq!(f.asked(), ["joined_rooms", "state hall"]);
        assert!(f.only_reads(), "{:?}", f.log);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_refused_read_is_confirmed_by_a_list_fetched_after_it() {
        // Continuwuity lets a removed account read nothing of the room. Once
        // can be a homeserver restarting: the room stays.
        let f = account_in(&[HALL], |_| refused(404), |_| listing(&[])).await;
        let once = ["joined_rooms", "state hall", "joined_rooms"];
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(0));
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert_eq!(f.asked(), once);
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(0));
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        // Found again a while after the first time: the account is out.
        apart().await;
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(1));
        assert_eq!(f.room(HALL).state(), RoomState::Left);
        // The pass right after the first asks nothing about the room.
        assert_eq!(
            f.asked(),
            [&once[..], &["joined_rooms"], &once[..]].concat()
        );
        assert!(f.only_reads(), "{:?}", f.log);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn one_list_after_the_last_refusal_confirms_them_all() {
        // The yard was joined on the homeserver by the time the second room
        // was refused; only a list fetched after both refusals shows that.
        let f = account_in(
            &[HALL, YARD],
            |_| refused(404),
            |n| {
                if n % 2 == 0 {
                    listing(&[])
                } else {
                    listing(&[YARD])
                }
            },
        )
        .await;
        for pass in [marked(0), marked(1)] {
            apart().await;
            f.log.lock().unwrap().clear();
            assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), pass);
            let asked = f.asked();
            assert_eq!(asked.len(), 4, "{asked:?}");
            assert_eq!(asked[0], "joined_rooms");
            assert_eq!(asked[3], "joined_rooms");
            let mut reads = asked[1..3].to_vec();
            reads.sort();
            assert_eq!(reads, ["state hall", "state yard"]);
        }
        assert_eq!(f.room(HALL).state(), RoomState::Left);
        assert_eq!(f.room(YARD).state(), RoomState::Joined);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_refused_or_failed_read_never_marks_by_itself() {
        // Refused, but the list fetched after the refusal has the room.
        let f = account_in(
            &[HALL],
            |_| refused(404),
            |n| {
                if n == 0 {
                    listing(&[])
                } else {
                    listing(&[HALL])
                }
            },
        )
        .await;
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(0));
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert_eq!(f.asked(), ["joined_rooms", "state hall", "joined_rooms"]);
        f.end().await;

        // A leave or a ban without the event is no more than a refusal: the
        // list fetched after it has the room, so it stays.
        for content in [
            json!({ "membership": "leave" }),
            json!({ "membership": "ban" }),
        ] {
            let shown = content.to_string();
            let f = account_in(
                &[HALL],
                move |_| (200, content.clone()),
                |n| {
                    if n == 0 {
                        listing(&[])
                    } else {
                        listing(&[HALL])
                    }
                },
            )
            .await;
            assert_eq!(
                f.active.reconcile_joined_rooms().await.unwrap(),
                marked(0),
                "{shown}"
            );
            assert_eq!(f.room(HALL).state(), RoomState::Joined, "{shown}");
            assert_eq!(
                f.asked(),
                ["joined_rooms", "state hall", "joined_rooms"],
                "{shown}"
            );
            f.end().await;
        }

        // The homeserver failing to answer says nothing at all.
        let f = account_in(
            &[HALL],
            |_| (500, json!({ "errcode": "M_UNKNOWN", "error": "down" })),
            |_| listing(&[]),
        )
        .await;
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(0));
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert_eq!(f.asked(), ["joined_rooms", "state hall"]);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_limit_or_a_failed_confirmation_ends_the_pass() {
        let f = account_in(
            &[HALL, YARD],
            |_| {
                (
                    429,
                    json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "slow down", "retry_after_ms": 90000 }),
                )
            },
            |_| listing(&[]),
        )
        .await;
        let error = f.active.reconcile_joined_rooms().await.unwrap_err();
        assert_eq!(error.matrix.and_then(|m| m.retry_after_ms), Some(90000));
        assert_eq!(
            f.asked().len(),
            2,
            "one room asked, then nothing: {:?}",
            f.asked()
        );
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert_eq!(f.room(YARD).state(), RoomState::Joined);
        f.end().await;

        // Both refused, and the list that would confirm it fails: one try.
        let f = account_in(
            &[HALL, YARD],
            |_| refused(404),
            |n| {
                if n == 0 {
                    listing(&[])
                } else {
                    (500, json!({ "errcode": "M_UNKNOWN", "error": "down" }))
                }
            },
        )
        .await;
        f.active.reconcile_joined_rooms().await.unwrap_err();
        let lists = f.asked().iter().filter(|a| *a == "joined_rooms").count();
        assert_eq!(lists, 2, "{:?}", f.asked());
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert_eq!(f.room(YARD).state(), RoomState::Joined);
        f.end().await;
    }

    /// Records the room as left on this device, as a sync, a mark or the
    /// user would have.
    async fn left_here(f: &Fixture, id: &str) {
        let room = f.room(id);
        let own = room.own_membership().await.unwrap();
        assert!(
            room.set_own_membership_if_unchanged(&own, RoomState::Left, None, || true)
                .await
                .unwrap()
        );
    }

    fn restored(n: usize) -> Pass {
        Pass {
            marked: 0,
            restored: n,
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_listed_room_comes_back_only_on_the_accounts_valid_join() {
        let mut someone_else = member(HALL, "join", "$j");
        someone_else["state_key"] = json!("@other:example.org");
        let answers = [
            refused(404),
            refused(403),
            (200, member(HALL, "invite", "$invite")),
            (200, member(HALL, "knock", "$knock")),
            (200, json!({ "membership": "join" })),
            (200, someone_else),
            (500, json!({ "errcode": "M_UNKNOWN", "error": "down" })),
        ];
        for answer in answers {
            let shown = answer.1.to_string();
            let f = account_in(&[HALL], move |_| answer.clone(), |_| listing(&[HALL])).await;
            left_here(&f, HALL).await;
            assert_eq!(
                f.active.reconcile_joined_rooms().await.unwrap(),
                marked(0),
                "{shown}"
            );
            assert_eq!(f.room(HALL).state(), RoomState::Left, "{shown}");
            f.end().await;
        }

        let f = account_in(
            &[HALL],
            |_| (200, member(HALL, "join", "$back")),
            |_| listing(&[HALL]),
        )
        .await;
        left_here(&f, HALL).await;
        assert_eq!(
            f.active.reconcile_joined_rooms().await.unwrap(),
            restored(1)
        );
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert_eq!(f.own_event_id(HALL).await.as_deref(), Some("$back"));
        assert_eq!(f.asked(), ["joined_rooms", "state hall"]);
        assert!(f.only_reads(), "{:?}", f.log);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_wrong_mark_is_corrected_by_the_same_rule() {
        // Marked on a stale leave, and listed with the account's join later.
        let reads = AtomicUsize::new(0);
        let f = account_in(
            &[HALL],
            move |_| {
                if reads.fetch_add(1, SeqCst) == 0 {
                    (200, member(HALL, "leave", "$leave"))
                } else {
                    (200, member(HALL, "join", "$back"))
                }
            },
            |n| {
                if n == 0 {
                    listing(&[])
                } else {
                    listing(&[HALL])
                }
            },
        )
        .await;
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(1));
        assert_eq!(f.room(HALL).state(), RoomState::Left);
        assert_eq!(f.own_event_id(HALL).await.as_deref(), Some("$leave"));

        apart().await;
        assert_eq!(
            f.active.reconcile_joined_rooms().await.unwrap(),
            restored(1)
        );
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert_eq!(f.own_event_id(HALL).await.as_deref(), Some("$back"));
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_search_index_follows_a_recorded_leave_and_return() {
        let reads = AtomicUsize::new(0);
        let f = account_in(
            &[HALL],
            move |_| {
                if reads.fetch_add(1, SeqCst) == 0 {
                    (200, member(HALL, "leave", "$leave"))
                } else {
                    (200, member(HALL, "join", "$back"))
                }
            },
            |n| {
                if n == 0 {
                    listing(&[])
                } else {
                    listing(&[HALL])
                }
            },
        )
        .await;
        f.active
            .search_pick_room(PickRoomParams {
                room_id: HALL.to_owned(),
                picked: true,
            })
            .await
            .unwrap();
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(1));
        // As a leave the sync brought: the room takes no more text, and is
        // no longer picked.
        let (picked, closed) = f.active.search_picks_and_closed().await;
        assert!(!picked.contains(&HALL.to_owned()), "{picked:?}");
        assert_eq!(closed, [HALL]);

        apart().await;
        assert_eq!(
            f.active.reconcile_joined_rooms().await.unwrap(),
            restored(1)
        );
        let (_, closed) = f.active.search_picks_and_closed().await;
        assert!(closed.is_empty(), "{closed:?}");
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_left_room_not_listed_costs_nothing() {
        let f = account_in(
            &[HALL],
            |_| (200, member(HALL, "join", "$j")),
            |_| listing(&[]),
        )
        .await;
        left_here(&f, HALL).await;
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(0));
        assert_eq!(f.asked(), ["joined_rooms"]);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_room_this_client_just_left_is_not_restored_by_an_earlier_pass() {
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        let f = account_in(
            &[HALL],
            move |_| {
                held.hold();
                (200, member(HALL, "join", "$stale-join"))
            },
            |_| listing(&[HALL]),
        )
        .await;
        left_here(&f, HALL).await;
        let active = f.active.clone();
        let pass = tokio::spawn(async move { active.reconcile_joined_rooms().await });
        gate.reached().await;
        // The user's leave finishes while the homeserver answers.
        f.active
            .note_membership_action(&RoomId::parse(HALL).unwrap());
        gate.open();
        assert_eq!(pass.await.unwrap().unwrap(), marked(0));
        assert_eq!(f.room(HALL).state(), RoomState::Left);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn joining_leaving_and_forgetting_here_are_counted() {
        let f = account_in(
            &[HALL],
            |_| (200, member(HALL, "join", "$j")),
            |_| listing(&[HALL]),
        )
        .await;
        let hall = RoomId::parse(HALL).unwrap();
        let params = || RoomParams {
            room_id: HALL.to_owned(),
        };
        let mut seen = f.active.membership_actions(&hall);
        f.active.leave(params()).await.unwrap();
        assert!(f.active.membership_actions(&hall) > seen);
        seen = f.active.membership_actions(&hall);
        f.active.forget(params()).await.unwrap();
        assert!(f.active.membership_actions(&hall) > seen);
        seen = f.active.membership_actions(&hall);
        f.active
            .join(JoinParams {
                id_or_alias: HALL.to_owned(),
                via: vec![],
            })
            .await
            .unwrap();
        assert!(f.active.membership_actions(&hall) > seen);
        f.end().await;
    }

    /// A join by address of a room being forgotten waits for the forget:
    /// the address is looked up first, and the room it names is joined by
    /// its ID once the homeserver answered the forget, never meanwhile.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_join_by_alias_waits_for_a_forget_of_its_room() {
        let answer = Arc::new(AtomicBool::new(false));
        let answering = answer.clone();
        let (account, active, dir, log) = signed_in(move |received: &Received| {
            let path = received.path.as_str();
            Some(
                if received.method == "POST" && (path.ends_with("/join") || path.contains("/join/"))
                {
                    (200, json!({ "room_id": HALL }))
                } else if path.contains("/directory/room/") {
                    (200, json!({ "room_id": HALL, "servers": ["example.org"] }))
                } else if path.contains("/state/m.room.encryption") {
                    (
                        404,
                        json!({ "errcode": "M_NOT_FOUND", "error": "not encrypted" }),
                    )
                } else if received.method == "POST" && path.ends_with("/leave") {
                    (200, json!({}))
                } else if received.method == "POST" && path.ends_with("/forget") {
                    tokio::task::block_in_place(|| {
                        while !answering.load(SeqCst) {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                    });
                    (200, json!({}))
                } else {
                    return None;
                },
            )
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        assert!(crate::account::stop_sync(&active.sync).await);
        active
            .leave(RoomParams {
                room_id: HALL.to_owned(),
            })
            .await
            .unwrap();
        log.lock().unwrap().clear();
        let sent = |what: &str| {
            log.lock()
                .unwrap()
                .iter()
                .position(|line| line.starts_with("POST") && line.contains(what))
        };
        let forgetting = {
            let active = active.clone();
            tokio::spawn(async move {
                active
                    .forget(RoomParams {
                        room_id: HALL.to_owned(),
                    })
                    .await
            })
        };
        for _ in 0..400 {
            if sent("/forget").is_some() {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        assert!(sent("/forget").is_some(), "the forget was not sent");
        let joining = {
            let active = active.clone();
            tokio::spawn(async move {
                active
                    .join(JoinParams {
                        id_or_alias: "#hall:example.org".to_owned(),
                        via: vec![],
                    })
                    .await
            })
        };
        for _ in 0..400 {
            if log
                .lock()
                .unwrap()
                .iter()
                .any(|line| line.contains("/directory/room/"))
            {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        sleep(Duration::from_millis(300)).await;
        // Let go before any assertion: a held answer would keep the test
        // from ending.
        let joined_early = sent("/join");
        answer.store(true, SeqCst);
        assert_eq!(
            joined_early, None,
            "joined while the room was being forgotten"
        );
        forgetting.await.unwrap().unwrap();
        assert_eq!(joining.await.unwrap().unwrap().room_id, HALL);
        let joined = sent("/join").expect("joined");
        assert!(joined > sent("/forget").unwrap());
        let line = log.lock().unwrap()[joined].clone();
        assert!(
            line.contains("/join/!hall") || line.contains("/join/%21hall"),
            "not joined by the room's ID: {line}"
        );
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_refused_token_or_an_unreadable_list_ends_the_pass() {
        let f = account_in(
            &[HALL, YARD],
            |_| {
                (
                    401,
                    json!({ "errcode": "M_UNKNOWN_TOKEN", "error": "Invalid access token" }),
                )
            },
            |_| listing(&[]),
        )
        .await;
        f.active.reconcile_joined_rooms().await.unwrap_err();
        assert_eq!(
            f.asked().len(),
            2,
            "one room asked, then nothing: {:?}",
            f.asked()
        );
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert_eq!(f.room(YARD).state(), RoomState::Joined);
        f.end().await;

        let f = account_in(
            &[HALL, YARD],
            |_| refused(404),
            |_| (200, json!({ "joined_rooms": [HALL, null] })),
        )
        .await;
        f.active.reconcile_joined_rooms().await.unwrap_err();
        assert_eq!(f.asked(), ["joined_rooms"]);
        assert_eq!(f.room(YARD).state(), RoomState::Joined);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_message_stopped_while_the_room_was_left_goes_out_once_when_it_comes_back() {
        let reads = AtomicUsize::new(0);
        let f = account_in(
            &[HALL],
            move |_| {
                if reads.fetch_add(1, SeqCst) < 2 {
                    refused(404)
                } else {
                    (200, member(HALL, "join", "$back"))
                }
            },
            |n| {
                if n < 4 {
                    listing(&[])
                } else {
                    listing(&[HALL])
                }
            },
        )
        .await;
        let queue = f.active.client.send_queue();
        queue.set_enabled(false).await;
        let room = f.room(HALL);
        let handle = room
            .send_queue()
            .send(RoomMessageEventContent::text_plain("still here").into())
            .await
            .expect("queued");
        let txn = handle.transaction_id().to_string();
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(0));
        apart().await;
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(1));

        // The queue tries while the room is left here, and gives up on it.
        queue.set_enabled(true).await;
        let stopped = async {
            for _ in 0..200 {
                let (echoes, _) = room.send_queue().subscribe().await.unwrap();
                if echoes.iter().any(|echo| {
                    matches!(
                        &echo.content,
                        LocalEchoContent::Event {
                            send_error: Some(_),
                            ..
                        }
                    )
                }) {
                    return true;
                }
                sleep(Duration::from_millis(25)).await;
            }
            false
        };
        assert!(stopped.await, "the message was never stopped");

        apart().await;
        assert_eq!(
            f.active.reconcile_joined_rooms().await.unwrap(),
            restored(1)
        );
        let sends = || {
            f.log
                .lock()
                .unwrap()
                .iter()
                .filter(|line| line.starts_with("PUT ") && line.contains("/send/m.room.message/"))
                .cloned()
                .collect::<Vec<_>>()
        };
        for _ in 0..200 {
            if !sends().is_empty() {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        // Once, under the transaction ID it was queued with.
        sleep(Duration::from_millis(500)).await;
        let sends = sends();
        assert_eq!(sends.len(), 1, "{sends:?}");
        assert!(
            sends[0].contains(&format!("/send/m.room.message/{txn}")),
            "{sends:?}"
        );
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_room_joined_after_the_snapshot_is_never_marked() {
        // The homeserver's list was read before the yard's join reached it,
        // and its stale member event still says leave.
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        let f = account_in(
            &[HALL],
            |name| {
                if name == "yard" {
                    (200, member(YARD, "leave", "$old-leave"))
                } else {
                    (200, member(HALL, "join", "$j"))
                }
            },
            move |n| {
                if n == 0 {
                    held.hold();
                }
                listing(&[HALL])
            },
        )
        .await;
        let active = f.active.clone();
        let pass = tokio::spawn(async move { active.reconcile_joined_rooms().await });
        gate.reached().await;
        // The join asks for the account's own member event, to learn whose
        // invite it accepted, while the pass is held: that read is not the
        // pass's.
        let before = f.asked().len();
        f.active
            .client
            .join_room_by_id(&RoomId::parse(YARD).unwrap())
            .await
            .expect("joined");
        let joined = f.asked().len();
        gate.open();
        assert_eq!(pass.await.unwrap().unwrap(), marked(0));
        assert_eq!(f.room(YARD).state(), RoomState::Joined);
        let asked = f.asked();
        assert!(
            !asked[..before]
                .iter()
                .chain(&asked[joined..])
                .any(|a| a.starts_with("state")),
            "{asked:?}"
        );
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_newer_membership_from_the_sync_is_never_overwritten() {
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        let f = account_in(
            &[HALL],
            move |_| {
                held.hold();
                (200, member(HALL, "ban", "$ban"))
            },
            |_| listing(&[]),
        )
        .await;
        let active = f.active.clone();
        let pass = tokio::spawn(async move { active.reconcile_joined_rooms().await });
        gate.reached().await;
        // While the homeserver answers, the sync stores the account's join.
        let rejoin = Raw::<AnySyncStateEvent>::from_json(
            serde_json::value::to_raw_value(&member(HALL, "join", "$rejoin")).unwrap(),
        );
        let mut changes = StateChanges::default();
        changes.add_state_event(
            &RoomId::parse(HALL).unwrap(),
            rejoin.deserialize().unwrap(),
            rejoin,
        );
        f.active
            .client
            .state_store()
            .save_changes(&changes)
            .await
            .unwrap();
        gate.open();
        assert_eq!(pass.await.unwrap().unwrap(), marked(0));
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        assert_eq!(f.own_event_id(HALL).await.as_deref(), Some("$rejoin"));
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn only_the_accounts_own_event_for_this_room_counts() {
        let mut someone_else = member(HALL, "ban", "$ban");
        someone_else["state_key"] = json!("@other:example.org");
        let mut another_room = member(HALL, "ban", "$ban");
        another_room["room_id"] = json!(YARD);
        let mut no_id = member(HALL, "ban", "$ban");
        no_id.as_object_mut().unwrap().remove("event_id");
        let mut bad_content = member(HALL, "ban", "$ban");
        bad_content["content"] = json!("ban");
        for answer in [someone_else, another_room, no_id, bad_content] {
            let shown = answer.to_string();
            let f = account_in(&[HALL], move |_| (200, answer.clone()), |_| listing(&[])).await;
            assert_eq!(
                f.active.reconcile_joined_rooms().await.unwrap(),
                marked(0),
                "{shown}"
            );
            assert_eq!(f.room(HALL).state(), RoomState::Joined, "{shown}");
            f.end().await;
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_stale_upgraded_room_never_touches_its_predecessor() {
        let f = account_in(
            &[OLD, HALL],
            |name| {
                if name == "old" {
                    (200, member(OLD, "join", "$j"))
                } else {
                    (200, member(HALL, "ban", "$ban"))
                }
            },
            |_| listing(&[OLD]),
        )
        .await;
        // The hall replaced the old room.
        let create = Raw::<AnySyncStateEvent>::from_json(
            serde_json::value::to_raw_value(&json!({
                "type": "m.room.create",
                "state_key": "",
                "sender": "@boss:example.org",
                "event_id": "$create",
                "origin_server_ts": 1,
                "content": {
                    "room_version": "11",
                    "predecessor": { "room_id": OLD },
                },
            }))
            .unwrap(),
        );
        let mut create =
            matrix_sdk_base::RawStateEventWithKeys::try_from_raw_state_event(create).unwrap();
        f.room(HALL)
            .update_and_save_room_info(|mut info| {
                info.handle_state_event(&mut create);
                (info, RoomInfoNotableUpdateReasons::empty())
            })
            .await
            .unwrap();
        assert_eq!(
            f.room(HALL)
                .predecessor_room()
                .map(|p| p.room_id.to_string()),
            Some(OLD.to_owned())
        );
        f.log.lock().unwrap().clear();

        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(1));
        assert_eq!(f.room(HALL).state(), RoomState::Banned);
        assert_eq!(f.room(OLD).state(), RoomState::Joined);
        assert_eq!(f.asked(), ["joined_rooms", "state hall"]);
        assert!(f.only_reads(), "{:?}", f.log);
        f.end().await;
    }

    fn hall() -> OwnedRoomId {
        OwnedRoomId::try_from(HALL).unwrap()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn one_room_is_checked_by_the_rules_of_a_pass() {
        // Banned, with the event: one read, recorded with it.
        let f = account_in(
            &[HALL],
            |_| (200, member(HALL, "ban", "$ban")),
            |_| listing(&[]),
        )
        .await;
        assert!(f.active.check_room(&hall()).await.unwrap());
        assert_eq!(f.room(HALL).state(), RoomState::Banned);
        assert_eq!(f.own_event_id(HALL).await.as_deref(), Some("$ban"));
        assert_eq!(f.asked(), ["state hall"]);
        // A room no longer joined is not asked about again.
        assert!(!f.active.check_room(&hall()).await.unwrap());
        assert_eq!(f.asked(), ["state hall"]);
        assert!(f.only_reads(), "{:?}", f.log);
        f.end().await;

        // Refused (Continuwuity), and confirmed by a list fetched after it,
        // twice in a row a while apart.
        let f = account_in(&[HALL], |_| refused(404), |_| listing(&[YARD])).await;
        assert!(!f.active.check_room(&hall()).await.unwrap());
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        apart().await;
        assert!(f.active.check_room(&hall()).await.unwrap());
        assert_eq!(f.room(HALL).state(), RoomState::Left);
        assert_eq!(f.asked(), ["state hall", "joined_rooms"].repeat(2));
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_refusal_hides_a_room_only_when_two_checks_in_a_row_find_it() {
        // Anything else found between the two starts it over: the room
        // listed after a refusal, the account's join, or this device's
        // membership of the room changing.
        let reads = Arc::new(AtomicUsize::new(0));
        let counted = reads.clone();
        let f = account_in(
            &[HALL],
            move |_| {
                if counted.fetch_add(1, SeqCst) == 1 {
                    (200, member(HALL, "join", "$j"))
                } else {
                    refused(404)
                }
            },
            |n| {
                if n == 2 {
                    listing(&[HALL])
                } else {
                    listing(&[])
                }
            },
        )
        .await;
        let room_id = hall();
        let check = || f.active.check_room(&room_id);
        // Refused, listed nowhere: a first finding.
        assert!(!check().await.unwrap());
        // The account's join: no evidence, and the first finding is void.
        apart().await;
        assert!(!check().await.unwrap());
        // Refused, listed nowhere: a first finding again.
        apart().await;
        assert!(!check().await.unwrap());
        // Refused, and listed after the refusal: void again.
        apart().await;
        assert!(!check().await.unwrap());
        // Refused, listed nowhere, then this client acts on the room.
        apart().await;
        assert!(!check().await.unwrap());
        f.active.note_membership_action(&hall());
        apart().await;
        assert!(!check().await.unwrap());
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        // The same membership, found twice in a row a while apart.
        apart().await;
        assert!(check().await.unwrap());
        assert_eq!(f.room(HALL).state(), RoomState::Left);
        assert_eq!(reads.load(SeqCst), 7);
        f.end().await;

        // A check and a pass keep the same count: a pass a while after a
        // check confirms what the check found, and the other way round.
        let f = account_in(&[HALL, YARD], |_| refused(404), |_| listing(&[])).await;
        assert!(!f.active.check_room(&hall()).await.unwrap());
        apart().await;
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(1));
        assert_eq!(f.room(HALL).state(), RoomState::Left);
        assert_eq!(f.room(YARD).state(), RoomState::Joined);
        apart().await;
        assert!(
            f.active
                .check_room(&RoomId::parse(YARD).unwrap())
                .await
                .unwrap()
        );
        assert_eq!(f.room(YARD).state(), RoomState::Left);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn one_room_is_never_marked_without_evidence() {
        let answers: [(u16, Value); 8] = [
            // Refused, or a leave or a ban without the event, but the list
            // fetched after it still has the room.
            refused(403),
            refused(404),
            (200, json!({ "membership": "leave" })),
            (200, json!({ "membership": "ban" })),
            // A member, or an answer that is no evidence.
            (200, member(HALL, "join", "$j")),
            (200, json!({ "membership": "invite" })),
            (
                200,
                json!({
                    "type": "m.room.member", "state_key": "@other:example.org",
                    "sender": "@boss:example.org", "event_id": "$o",
                    "origin_server_ts": 5, "content": { "membership": "ban" },
                }),
            ),
            (200, member(YARD, "leave", "$elsewhere")),
        ];
        for answer in answers {
            let shown = answer.1.to_string();
            let f = account_in(&[HALL], move |_| answer.clone(), |_| listing(&[HALL])).await;
            assert!(!f.active.check_room(&hall()).await.unwrap(), "{shown}");
            assert_eq!(f.room(HALL).state(), RoomState::Joined, "{shown}");
            f.end().await;
        }

        // A failed read, or a refused token, is an error and marks nothing.
        for answer in [
            (500, json!({ "errcode": "M_UNKNOWN", "error": "broken" })),
            (
                401,
                json!({ "errcode": "M_UNKNOWN_TOKEN", "error": "Invalid access token" }),
            ),
        ] {
            let f = account_in(&[HALL], move |_| answer.clone(), |_| listing(&[])).await;
            f.active.check_room(&hall()).await.unwrap_err();
            assert_eq!(f.room(HALL).state(), RoomState::Joined);
            assert_eq!(f.asked(), ["state hall"]);
            f.end().await;
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn one_room_is_never_brought_back() {
        let f = account_in(
            &[HALL],
            |_| (200, member(HALL, "join", "$j")),
            |_| listing(&[HALL]),
        )
        .await;
        left_here(&f, HALL).await;
        assert!(!f.active.check_room(&hall()).await.unwrap());
        assert_eq!(f.room(HALL).state(), RoomState::Left);
        assert!(f.asked().is_empty(), "{:?}", f.asked());
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn one_room_this_client_changed_meanwhile_is_left_alone() {
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        let f = account_in(
            &[HALL],
            move |_| {
                held.hold();
                (200, member(HALL, "ban", "$ban"))
            },
            |_| listing(&[]),
        )
        .await;
        let active = f.active.clone();
        let check = tokio::spawn(async move { active.check_room(&hall()).await });
        gate.reached().await;
        // This client left and joined again while the homeserver was asked.
        f.active.note_membership_action(&hall());
        gate.open();
        assert!(!check.await.unwrap().unwrap());
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        f.end().await;
    }

    /// Sends a command the way the UI does, and waits for its answer.
    async fn ask(account: &crate::AccountBackend, request: dirac_protocol::Request) {
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        let conn = crate::Connection::new(Arc::new(move |down| {
            let _ = sent.send(down);
        }));
        account.request(&conn, 1, request, None);
        tokio::time::timeout(Duration::from_secs(10), received.recv())
            .await
            .expect("an answer")
            .expect("an answer");
    }

    async fn until_not_joined(f: &Fixture) -> RoomState {
        for _ in 0..100 {
            if f.room(HALL).state() != RoomState::Joined {
                break;
            }
            sleep(Duration::from_millis(50)).await;
        }
        f.room(HALL).state()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_refused_command_has_the_room_checked_at_once() {
        // Typing in a room the account was banned from, unknown to the sync:
        // the homeserver refuses it.
        let f = account_in(
            &[HALL],
            |_| (200, member(HALL, "ban", "$ban")),
            |_| listing(&[]),
        )
        .await;
        let typing = || {
            dirac_protocol::Request::RoomSetTyping(TypingParams {
                room_id: HALL.to_owned(),
                typing: true,
            })
        };
        ask(&f.account, typing()).await;
        assert_eq!(until_not_joined(&f).await, RoomState::Banned);
        assert_eq!(
            f.asked()
                .into_iter()
                .filter(|line| !line.contains("/typing/"))
                .collect::<Vec<_>>(),
            ["state hall"]
        );
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn refusals_in_a_row_ask_about_the_room_once_at_a_time() {
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        let f = account_in(
            &[HALL],
            move |_| {
                held.hold();
                (200, member(HALL, "join", "$j"))
            },
            |_| listing(&[HALL]),
        )
        .await;
        f.active.check_in_background(&hall());
        gate.reached().await;
        f.active.check_in_background(&hall());
        f.active.check_in_background(&hall());
        gate.open();
        for _ in 0..100 {
            if f.active
                .membership_checks
                .lock()
                .unwrap()
                .running
                .is_empty()
            {
                break;
            }
            sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(f.asked(), ["state hall"]);
        // Once it is done, and a while after it began, the next refusal
        // checks again.
        apart().await;
        f.active.check_in_background(&hall());
        for _ in 0..100 {
            if f.asked().len() == 2 {
                break;
            }
            sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(f.asked(), ["state hall", "state hall"]);
        f.end().await;
    }

    /// Waits until no check of a room is under way.
    async fn until_checked(f: &Fixture) {
        for _ in 0..100 {
            if f.active
                .membership_checks
                .lock()
                .unwrap()
                .running
                .is_empty()
            {
                return;
            }
            sleep(Duration::from_millis(20)).await;
        }
        panic!("a check never ended");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn one_check_of_a_room_at_a_time_whatever_starts_it() {
        let gate = Arc::new(Gate::default());
        let held = gate.clone();
        let f = account_in(
            &[HALL],
            move |_| {
                held.hold();
                refused(404)
            },
            |_| listing(&[]),
        )
        .await;
        // A refused command has the room checked, and the homeserver takes
        // longer to answer than a check is apart from the next.
        f.active.check_in_background(&hall());
        gate.reached().await;
        apart().await;
        // The UI's check, a pass and another refusal ask nothing meanwhile.
        assert!(!f.active.check_room(&hall()).await.unwrap());
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(0));
        f.active.check_in_background(&hall());
        sleep(Duration::from_millis(100)).await;
        gate.open();
        until_checked(&f).await;
        assert_eq!(f.asked(), ["state hall", "joined_rooms", "joined_rooms"]);
        assert_eq!(f.room(HALL).state(), RoomState::Joined);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_room_is_checked_at_most_once_in_an_interval() {
        // The homeserver refuses typing for a reason of its own: the account
        // is in the room.
        let f = account_in(
            &[HALL],
            |_| (200, member(HALL, "join", "$j")),
            |_| listing(&[]),
        )
        .await;
        let typing = || {
            dirac_protocol::Request::RoomSetTyping(TypingParams {
                room_id: HALL.to_owned(),
                typing: true,
            })
        };
        let asked = || {
            f.asked()
                .into_iter()
                .filter(|line| !line.contains("/typing/"))
                .collect::<Vec<_>>()
        };
        // The first refusal has the room checked.
        ask(&f.account, typing()).await;
        for _ in 0..100 {
            if !asked().is_empty() {
                break;
            }
            sleep(Duration::from_millis(10)).await;
        }
        until_checked(&f).await;
        // The next ones, soon after, do not.
        for _ in 0..2 {
            ask(&f.account, typing()).await;
            sleep(Duration::from_millis(50)).await;
        }
        // Nor does the UI's check, nor a pass, ask so soon after.
        assert!(!f.active.check_room(&hall()).await.unwrap());
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(0));
        assert_eq!(asked(), ["state hall", "joined_rooms"]);
        // A while after the check began, the room may be checked again.
        apart().await;
        assert!(!f.active.check_room(&hall()).await.unwrap());
        assert_eq!(asked(), ["state hall", "joined_rooms", "state hall"]);
        f.end().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_limited_read_holds_back_every_check_until_the_time_given() {
        let reads = AtomicUsize::new(0);
        let f = account_in(
            &[HALL, YARD],
            move |_| {
                if reads.fetch_add(1, SeqCst) == 0 {
                    (
                        429,
                        json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "slow down", "retry_after_ms": 1500 }),
                    )
                } else {
                    (200, member(YARD, "join", "$j"))
                }
            },
            |_| listing(&[]),
        )
        .await;
        let yard = RoomId::parse(YARD).unwrap();
        f.active.check_room(&hall()).await.unwrap_err();
        // Past the interval between two checks, but not the time given:
        // neither another room nor a pass is asked about.
        apart().await;
        assert!(!f.active.check_room(&yard).await.unwrap());
        assert_eq!(f.active.reconcile_joined_rooms().await.unwrap(), marked(0));
        assert_eq!(f.asked(), ["state hall"]);
        sleep(Duration::from_millis(1000)).await;
        assert!(!f.active.check_room(&yard).await.unwrap());
        assert_eq!(f.asked(), ["state hall", "state yard"]);
        f.end().await;

        // A list limited without a time holds back checks for an interval.
        let f = account_in(
            &[HALL],
            |_| (200, member(HALL, "join", "$j")),
            |_| {
                (
                    429,
                    json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "slow down" }),
                )
            },
        )
        .await;
        f.active.reconcile_joined_rooms().await.unwrap_err();
        assert!(!f.active.check_room(&hall()).await.unwrap());
        assert_eq!(f.asked(), ["joined_rooms"]);
        apart().await;
        assert!(!f.active.check_room(&hall()).await.unwrap());
        assert_eq!(f.asked(), ["joined_rooms", "state hall"]);
        f.end().await;
    }

    #[test]
    fn no_check_starts_while_the_account_is_offline() {
        let mut checks = Checks::default();
        assert_eq!(checks.begin(&hall(), true), None);
        assert!(checks.running.is_empty() && checks.last.is_empty());
        assert!(checks.begin(&hall(), false).is_some());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn checking_membership_is_a_command() {
        let f = account_in(
            &[HALL],
            |_| (200, member(HALL, "ban", "$ban")),
            |_| listing(&[]),
        )
        .await;
        let request = dirac_protocol::Request::RoomCheckMembership(RoomParams {
            room_id: HALL.to_owned(),
        });
        assert_eq!(room_of(&request), None, "the check is not checked again");
        ask(&f.account, request).await;
        assert_eq!(f.room(HALL).state(), RoomState::Banned);
        f.end().await;
    }

    /// `/converttodm` reads the member list with `raw.request`, from the
    /// homeserver: a list that takes long and then fails is waited for and
    /// fails the command, and nothing local stands in for it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_member_list_held_back_and_then_refused_fails_the_request() {
        let (account, active, dir, _) = signed_in(|received: &Received| {
            received.path.ends_with("/members").then(|| {
                // Runs on a thread of the test's own runtime.
                std::thread::sleep(Duration::from_millis(800));
                (
                    500,
                    json!({ "errcode": "M_UNKNOWN", "error": "members are not ready" }),
                )
            })
        })
        .await;
        let started = std::time::Instant::now();
        let error = active
            .raw_request(RawRequestParams {
                method: "GET".to_owned(),
                path: "/_matrix/client/v3/rooms/%21hall%3Aexample.org/members".to_owned(),
                query: None,
                body: None,
            })
            .await
            .expect_err("the member list failed");
        assert!(started.elapsed() >= Duration::from_millis(800));
        assert_eq!(error.matrix.as_ref().map(|m| m.status), Some(500));
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_room_of_a_command_is_found() {
        let raw = |path: &str| {
            room_of(&dirac_protocol::Request::RawRequest(RawRequestParams {
                method: "GET".to_owned(),
                path: path.to_owned(),
                query: None,
                body: None,
            }))
        };
        assert_eq!(
            raw("/_matrix/client/v3/rooms/%21hall%3Aexample.org/members").as_deref(),
            Some(RoomId::parse(HALL).unwrap().as_ref())
        );
        assert_eq!(
            raw("/_matrix/client/v3/rooms/!hall:example.org/send/m.room.message/1").as_deref(),
            Some(RoomId::parse(HALL).unwrap().as_ref())
        );
        assert_eq!(raw("/_matrix/client/v3/joined_rooms"), None);
    }

    #[test]
    fn only_a_forbidden_refusal_starts_a_check() {
        let error = |errcode: &str, status: u16| BackendError {
            code: dirac_protocol::ErrorCode::Matrix,
            message: String::new(),
            matrix: Some(dirac_protocol::MatrixErrorInfo {
                errcode: errcode.to_owned(),
                status,
                retry_after_ms: None,
            }),
        };
        assert!(may_mean_removed(&error("M_FORBIDDEN", 403)));
        assert!(!may_mean_removed(&error("M_NOT_FOUND", 404)));
        assert!(!may_mean_removed(&error("M_LIMIT_EXCEEDED", 429)));
        assert!(!may_mean_removed(&BackendError::internal("broken")));
    }

    #[test]
    fn the_own_member_state_is_read_in_both_forms() {
        let hall = RoomId::parse(HALL).unwrap();
        let ban = member(HALL, "ban", "$ban");
        assert_eq!(said(&ban, &hall, ME), Some(Said::Banned(Some(ban.clone()))));
        // Without a room ID, as the sync carries it.
        let mut bare = member(HALL, "join", "$j");
        bare.as_object_mut().unwrap().remove("room_id");
        assert_eq!(
            said(&bare, &hall, ME),
            Some(Said::Joined(Some(bare.clone())))
        );
        // Content alone, from a homeserver without `format=event`.
        assert_eq!(
            said(
                &json!({ "membership": "leave", "reason": "bye" }),
                &hall,
                ME
            ),
            Some(Said::Left(None))
        );
        assert_eq!(
            said(&json!({ "membership": "invite" }), &hall, ME),
            Some(Said::Other)
        );
        // Someone else's event, or another room's, is no evidence at all.
        let mut other = ban.clone();
        other["state_key"] = json!("@other:example.org");
        assert_eq!(said(&other, &hall, ME), None);
        let mut elsewhere = ban.clone();
        elsewhere["room_id"] = json!(YARD);
        assert_eq!(said(&elsewhere, &hall, ME), None);
        let mut not_member = ban.clone();
        not_member["type"] = json!("m.room.name");
        assert_eq!(said(&not_member, &hall, ME), None);
        assert_eq!(
            said(&json!({ "content": { "membership": "ban" } }), &hall, ME),
            None
        );
        assert_eq!(said(&json!({}), &hall, ME), None);
    }

    #[test]
    fn ids_are_encoded_in_paths() {
        assert_eq!(segment("!hall:example.org"), "%21hall%3Aexample.org");
        assert_eq!(segment("@me:x.org"), "%40me%3Ax.org");
    }
}
