//! One room: the `room`, `members`, `typing` and `accountData` streams, and
//! the commands that act on a room. Also `typingRooms`, the typing in every
//! room.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex, atomic::AtomicU32},
    time::Duration,
};

use dirac_protocol::{
    BackendError, ErrorCode, Json, KeyedOp, MatrixErrorInfo, RawRequestParams,
    rooms::{
        AccountDataEntry, AccountDataParams, CreateRoomParams, EventAtParams, EventIdResult,
        GetStateParams, GetStatesParams, HistoryShare, InviteResult, JoinParams,
        ListAccountDataParams, Member, MemberActionParams, MemberParams, Membership, RoomDetails,
        RoomIdResult, RoomParams, RoomStateEvent, RoomStateParams, RoomStates, RoomTyping, RowRule,
        SetAccountDataParams, SetStateParams, TypingParams, UserParams, UserRooms, UsersParams,
    },
};
use futures_util::StreamExt;
use matrix_sdk::{
    Client, HistoryNotShared, InviteHistory, Room, RoomState,
    deserialized_responses::{RawAnySyncOrStrippedState, TimelineEvent},
    event_handler::RawEvent,
    reqwest::Method,
    room::{MessagesOptions, RoomMember},
    ruma::{
        EventId, MilliSecondsSinceUnixEpoch, OwnedEventId, OwnedRoomId, OwnedRoomOrAliasId,
        OwnedServerName, OwnedUserId, RoomAliasId, RoomId, RoomOrAliasId, UInt, UserId,
        api::client::room::{get_event_by_timestamp, get_room_event},
        events::{
            AnyGlobalAccountDataEvent, AnyRoomAccountDataEvent, AnySyncTimelineEvent,
            GlobalAccountDataEventType, RoomAccountDataEventType, StateEventType,
            fully_read::FullyReadEventContent,
            room::{member::MembershipState, power_levels::UserPowerLevel},
        },
        room_version_rules::RoomVersionRules,
        serde::Raw,
        time::Instant,
    },
    sleep::sleep,
    sync::RoomUpdate,
};
use matrix_sdk_base::store::redaction_targets::targets_of_json;
use matrix_sdk_ui::room_list_service::RoomListLoadingState;
use matrix_sdk_ui::timeline::default_event_filter;
use serde_json::Value;
use tokio::sync::{broadcast::error::RecvError, mpsc};

use super::{
    Active,
    arranged::list_of,
    gaps::Rejoin,
    kept::Kept,
    ledger::Book,
    members_told::MembersTold,
    pins::Pins,
    rooms::summarize,
    unread::{self, Rules, Touch},
    walks::asked_again,
};
use crate::{
    conn::Emitter,
    error::{Context, IntoBackendError, Result},
    util::{KeyedDiffer, raw_value},
};

/// Whether the room's timeline shows an event with a place of its own, by the
/// SDK's own rule for that: a reaction, an edit or a deletion is folded into
/// the event it applies to, and a reply in a thread shows in its thread.
fn shown_in_timeline(event: &Value, rules: &RoomVersionRules) -> bool {
    if event["content"]["m.relates_to"]["rel_type"] == "m.thread" {
        return false;
    }
    serde_json::from_value::<AnySyncTimelineEvent>(event.clone())
        .is_ok_and(|event| default_event_filter(&event, rules))
}

/// State events the timeline shows a row for whatever the settings say.
const SHOWN_STATE: &[&str] = &[
    "m.room.name",
    "m.room.topic",
    "m.room.avatar",
    "m.room.pinned_events",
    "m.room.tombstone",
];

/// Events the timeline shows as a message: sender, avatar, body.
const MESSAGE_LIKE: &[&str] = &[
    "m.room.message",
    "m.sticker",
    "m.poll.start",
    "org.matrix.msc3381.poll.start",
    "m.room.encrypted",
];

/// Whether the timeline gives an event a row, by the rule the web client's
/// timeline keeps (`isShown` in `timelineRows.ts`), with the user's settings
/// in `rows`: on top of what the SDK folds away, a redacted message, a state
/// event other than the few it always shows and a membership event that
/// changes nothing have a row only with hidden events shown, and membership
/// and profile changes only when they are not hidden.
fn row_shown(event: &Value, rules: &RoomVersionRules, rows: &RowRule) -> bool {
    if !shown_in_timeline(event, rules) {
        return false;
    }
    let event_type = event["type"].as_str().unwrap_or_default();
    let content = &event["content"];
    let redacted = event.pointer("/unsigned/redacted_because").is_some()
        || content.as_object().is_none_or(serde_json::Map::is_empty);
    if MESSAGE_LIKE.contains(&event_type) {
        return !redacted || rows.show_hidden;
    }
    if event_type == "m.room.member" {
        let prev = event
            .pointer("/unsigned/prev_content")
            .or_else(|| event.get("prev_content"));
        let membership = |c: Option<&Value>| {
            c.and_then(|c| c["membership"].as_str())
                .unwrap_or("leave")
                .to_owned()
        };
        let (before, now) = (membership(prev), membership(Some(content)));
        if before != now {
            return !rows.hide_membership;
        }
        let changed = |key: &str| prev.map(|p| &p[key]) != Some(&content[key]);
        if now == "join" && (changed("displayname") || changed("avatar_url")) {
            return !rows.hide_profile;
        }
        return rows.show_hidden;
    }
    if event.get("state_key").is_some() {
        return rows.show_hidden || SHOWN_STATE.contains(&event_type);
    }
    rows.show_hidden
}

/// Whether a homeserver's answer to the stable route of an endpoint says that
/// it does not know the route, rather than that it found nothing.
fn route_unknown(status: u16, errcode: Option<&str>) -> bool {
    errcode == Some("M_UNRECOGNIZED")
        || (matches!(status, 404 | 405) && errcode != Some("M_NOT_FOUND"))
}

fn user_id(user_id: &str) -> Result<OwnedUserId> {
    UserId::parse(user_id).map_err(|e| BackendError::bad_request(format!("user ID: {e}")))
}

pub(super) fn power_level(level: UserPowerLevel) -> Option<i64> {
    match level {
        UserPowerLevel::Int(level) => Some(level.into()),
        // A room creator in room versions that give creators unlimited power.
        _ => None,
    }
}

/// How often a room's whole member list is fetched at most where nothing says
/// that members are missing from what is shown: what a homeserver does for it
/// grows with the room.
const MEMBERS_BY_ITSELF: Duration = Duration::from_secs(60 * 60);
/// How often at most when the user opens the room or its list, or the sync
/// skipped part of the room, and the list is not all here.
const MEMBERS_LACKING: Duration = Duration::from_secs(5 * 60);
/// How many times as long as the last fetch ran it is at least until the next:
/// a list that takes the homeserver a minute is fetched once an hour.
const MEMBERS_RAN_TIMES: u32 = 60;
/// How long at least after a fetch that failed.
const MEMBERS_FAILED: Duration = Duration::from_secs(60);
/// How long at least after a fetch of a call for what the sync skipped.
const MEMBERS_SKIPPED: Duration = Duration::from_secs(60);
const MEMBERS_KEY_FAILED: Duration = Duration::from_secs(10);
/// How many lists one fetch for a key asks for at most, where what the sync
/// skipped meanwhile makes the last one too old.
const MEMBERS_KEY_LISTS: u32 = 2;
/// How long they wait to be sent, in all: a message may wait for them too.
const MEMBERS_KEY_WAITS: Duration = Duration::from_secs(10);

/// Why a room's whole member list is fetched.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum MembersFor {
    /// The user opened the room or the list, or the sync skipped part of the
    /// room: nothing says who came or left there.
    Lacking,
    /// The list is not known to be all here, but what is known of its changes
    /// is shown.
    ItsOwn,
    /// A call goes by it: it has every change up to the last the sync skipped.
    Call,
    /// A key of a call goes by it, for something that began then
    /// (`Room::members_known_since`).
    Key(u64),
    /// Someone in the call is not known to be in the room.
    Caller,
    /// The same, and the homeserver does not give their member event alone.
    Withheld,
}

impl MembersFor {
    /// Whether the room's list as it is will do.
    fn has(self, room: &Room) -> bool {
        match self {
            Self::Lacking | Self::ItsOwn | Self::Caller | Self::Withheld => {
                room.are_members_synced()
            }
            Self::Call => room.members_usable_since(0),
            Self::Key(since) => room.members_known_since(since),
        }
    }
}

/// The last fetch of a room's whole member list, or of one member.
#[derive(Clone, Copy, Debug)]
struct MembersFetched {
    at: Instant,
    /// How long it ran.
    ran: Duration,
    failed: bool,
    /// The homeserver refused it: no list asks again by itself until the
    /// account joined the room anew.
    refused: bool,
    /// Whether a call fetched it for what the sync skipped, or for someone
    /// whose member event is withheld.
    skipped: bool,
}

impl MembersFetched {
    /// One that began at `started`, until it answers: also where it is given
    /// up on the way.
    fn given_up(started: Instant) -> Self {
        Self {
            at: started,
            ran: Duration::ZERO,
            failed: true,
            refused: false,
            skipped: false,
        }
    }

    /// One asked at `asked` that ended now. It ran for no longer than a list
    /// that lacks members waits for the next: the clock may count the hours a
    /// computer slept with it under way.
    fn since(asked: Instant, failed: bool) -> Self {
        let at = Instant::now();
        Self {
            at,
            ran: at.saturating_duration_since(asked).min(MEMBERS_LACKING),
            failed,
            refused: false,
            skipped: false,
        }
    }

    fn next(&self, why: MembersFor) -> Instant {
        self.at
            + match why {
                MembersFor::Key(_) | MembersFor::Caller if self.failed => {
                    self.ran.max(MEMBERS_KEY_FAILED)
                }
                _ if self.failed => self.ran.max(MEMBERS_FAILED),
                MembersFor::Call | MembersFor::Withheld if self.skipped => {
                    self.ran.max(MEMBERS_SKIPPED)
                }
                // The last one was before what the sync skipped, or before
                // they came.
                MembersFor::Key(_) | MembersFor::Call | MembersFor::Withheld => Duration::ZERO,
                MembersFor::Lacking | MembersFor::Caller => {
                    (self.ran * MEMBERS_RAN_TIMES).clamp(MEMBERS_LACKING, MEMBERS_BY_ITSELF)
                }
                MembersFor::ItsOwn => MEMBERS_BY_ITSELF,
            }
    }
}

/// A room, and the member where only one was fetched.
type MembersKey = (OwnedRoomId, Option<OwnedUserId>);

/// The last fetch, held by the one under way.
type LastFetch = Arc<tokio::sync::Mutex<Option<MembersFetched>>>;

/// The fetches of members in this run.
pub(crate) struct MemberFetches {
    last: Mutex<HashMap<MembersKey, LastFetch>>,
    /// The rooms whose list just came.
    came: tokio::sync::broadcast::Sender<OwnedRoomId>,
    /// The rooms whose list was all here once in this run.
    loaded: Mutex<HashSet<OwnedRoomId>>,
}

impl MemberFetches {
    /// The last fetch of the room's list, or of `user` alone.
    fn last(&self, room: &Room, user: Option<&UserId>) -> LastFetch {
        let key = (room.room_id().to_owned(), user.map(ToOwned::to_owned));
        self.last.lock().unwrap().entry(key).or_default().clone()
    }

    /// Whether the homeserver refused the room's list when last asked.
    fn refused(&self, room: &Room) -> bool {
        let last = self.last(room, None);
        let last = last.try_lock();
        last.is_ok_and(|last| last.is_some_and(|last| last.refused))
    }

    /// A member of the room was stored where no sync told of it: whoever shows
    /// the list reads it again.
    pub(super) fn stored(&self, room_id: &RoomId) {
        let _ = self.came.send(room_id.to_owned());
    }

    /// The account joined the room anew: its list may be fetched at once.
    pub(super) fn joined_anew(&self, room_id: &RoomId) {
        self.left(room_id);
        self.loaded.lock().unwrap().remove(room_id);
    }

    /// The account left the room: its list may be fetched as soon as it is back,
    /// also from another device. Until then it is shown as it is.
    pub(super) fn left(&self, room_id: &RoomId) {
        self.last
            .lock()
            .unwrap()
            .retain(|(room, _), _| room != room_id);
    }

    /// Whether the room's list is all here, or was: one that fell behind is
    /// shown as it is, with what is known of its changes, until it is fetched
    /// again, and does not load anew.
    fn loaded(&self, room: &Room) -> bool {
        let mut loaded = self.loaded.lock().unwrap();
        if room.are_members_synced() {
            loaded.insert(room.room_id().to_owned());
            return true;
        }
        loaded.contains(room.room_id())
    }
}

impl Default for MemberFetches {
    fn default() -> Self {
        Self {
            last: Default::default(),
            came: tokio::sync::broadcast::channel(16).0,
            loaded: Default::default(),
        }
    }
}

pub(super) fn shown_membership(membership: &MembershipState) -> Membership {
    match membership {
        MembershipState::Join => Membership::Joined,
        MembershipState::Invite => Membership::Invited,
        MembershipState::Knock => Membership::Knocked,
        MembershipState::Ban => Membership::Banned,
        _ => Membership::Left,
    }
}

pub(super) fn member(member: &RoomMember) -> Member {
    Member {
        user_id: member.user_id().to_string(),
        display_name: member.display_name().map(str::to_owned),
        avatar_url: member.avatar_url().map(|u| u.to_string()),
        membership: shown_membership(member.membership()),
        power_level: power_level(member.power_level()),
        name_ambiguous: member.name_ambiguous(),
        ignored: member.is_ignored(),
        changed_by: changed_by(member.event()),
        membership_ts: member.event().origin_server_ts().map(|ts| u64::from(ts.0)),
    }
}

/// Who sent a membership event, when it is not the member it is about.
fn changed_by(event: &matrix_sdk_base::deserialized_responses::MemberEvent) -> Option<String> {
    let sender = event.sender();
    (sender != event.user_id()).then(|| sender.to_string())
}

pub(super) fn state_json(event: &RawAnySyncOrStrippedState) -> Option<Value> {
    match event {
        RawAnySyncOrStrippedState::Sync(raw) => raw_value(raw),
        RawAnySyncOrStrippedState::Stripped(raw) => raw_value(raw),
    }
}

/// The state the sync brings for every room (the SDK's required state, with
/// the names a room gives its power levels added in our fork). Anything
/// else, such as an emoji pack, is in the store only if it happened to pass
/// by in a timeline, and has to be asked for.
const SYNCED_STATE: &[&str] = &[
    "m.room.name",
    "m.room.encryption",
    "m.room.member",
    "m.room.topic",
    "m.room.avatar",
    "m.room.canonical_alias",
    "m.room.power_levels",
    "m.room.join_rules",
    "m.room.tombstone",
    "m.room.create",
    "m.room.history_visibility",
    "m.room.pinned_events",
    "m.space.parent",
    "m.space.child",
    "in.cinny.room.power_level_tags",
];

/// The name of the connection the state requests are made on, apart from the
/// ones the SDK syncs on.
const STATE_CONNECTION: &str = "dirac-state";
/// The sliding sync connection the state of many rooms is asked on.
const STATES_CONNECTION: &str = "dirac-states";
/// How many rooms one request asks for.
const STATE_BATCH: usize = 50;
const SLIDING_SYNC_PATH: &str = "/_matrix/client/unstable/org.matrix.simplified_msc3575/sync";

fn origin_ts(event: &Value) -> u64 {
    event
        .get("origin_server_ts")
        .and_then(Value::as_u64)
        .unwrap_or(0)
}

/// How long after asking the homeserver for a room's state a gap in the
/// sync makes the backend ask again.
#[cfg(not(test))]
const STATE_REFETCH_AFTER_MS: u64 = 30_000;
#[cfg(test)]
const STATE_REFETCH_AFTER_MS: u64 = 1_500;
/// How long what the homeserver said about a room's state is used without
/// asking again, at most: changes of it that the sync brings are taken in
/// ([`follow_states`]), and a room whose sync left something out is asked
/// about again the next time its state is wanted.
const STATE_CACHE_MS: u64 = 12 * 60 * 60 * 1000;
/// How long a `roomState` stream waits before it asks the homeserver again
/// for state it could not get, after each failure in a row.
const STATE_RETRY_MS: &[u64] = &[2_000, 5_000, 15_000, 30_000, 60_000];

/// When to ask again after `failures` failures in a row, from `now`.
fn state_retry_at(now: u64, failures: usize) -> u64 {
    now + STATE_RETRY_MS[failures.min(STATE_RETRY_MS.len() - 1)]
}

/// Takes in a state event that is newer than what is known under its key.
fn upsert_state(known: &mut Vec<Value>, event: Value) {
    let Some(key) = event.get("state_key").and_then(Value::as_str) else {
        return;
    };
    known.retain(|e| e.get("state_key").and_then(Value::as_str) != Some(key));
    known.push(event);
}

/// Puts what the store has and what the homeserver said together: for each
/// state key, the later of the two.
fn merge_state(stored: Vec<Value>, fetched: &[Value]) -> Vec<Value> {
    let mut merged = stored;
    for event in fetched {
        let Some(key) = event.get("state_key").and_then(Value::as_str) else {
            continue;
        };
        let known = merged
            .iter_mut()
            .find(|e| e.get("state_key").and_then(Value::as_str) == Some(key));
        match known {
            Some(known) if origin_ts(known) >= origin_ts(event) => {}
            Some(known) => *known = event.clone(),
            None => merged.push(event.clone()),
        }
    }
    merged
}

/// Whether a state event of this type and state key turns the room's
/// encryption on: only `m.room.encryption` with the empty state key does (a
/// missing key counts as empty). Any other is an ordinary state event, which
/// this client does not wait on.
fn turns_encryption_on(event_type: Option<&str>, state_key: Option<&str>) -> bool {
    event_type == Some("m.room.encryption") && state_key.unwrap_or_default().is_empty()
}

/// Whether a `createRoom` request body asks for the room's encryption in its
/// initial state.
pub(super) fn creates_encrypted(request: &Value) -> bool {
    request
        .get("initial_state")
        .and_then(Value::as_array)
        .is_some_and(|state| {
            state.iter().any(|event| {
                turns_encryption_on(
                    event.get("type").and_then(Value::as_str),
                    event.get("state_key").and_then(Value::as_str),
                )
            })
        })
}

fn state_key_of(event: &Value) -> Option<&str> {
    event.get("state_key").and_then(Value::as_str)
}

fn event_id_of(event: &Value) -> Option<&str> {
    event.get("event_id").and_then(Value::as_str)
}

/// Takes a redaction that went by in a timeline into what is known: the
/// state event it names keeps its keys and loses its content.
fn redact_state(known: &mut [Value], redaction: &Value) {
    let Some(redacts) = redaction
        .get("redacts")
        .or_else(|| redaction.pointer("/content/redacts"))
        .and_then(Value::as_str)
    else {
        return;
    };
    for event in known.iter_mut() {
        if event_id_of(event) == Some(redacts) {
            event["content"] = Value::Object(Default::default());
        }
    }
}

/// The state this device set itself, by state key, each with the event ID
/// the homeserver's state had under that key when it was set. An echo is
/// shown in place of the homeserver's state until that state is no longer
/// the one it replaced: the sync brought the echo's own event (which may
/// be redacted later) or someone else's. Clocks are not compared: this
/// device's own may run ahead of the homeserver's.
#[derive(Default)]
struct Echoes(std::collections::HashMap<String, (Value, Option<String>)>);

impl Echoes {
    fn add(&mut self, event: Value, current: &[Value]) {
        let Some(key) = state_key_of(&event).map(str::to_owned) else {
            return;
        };
        let base = Self::event_id_under(current, &key);
        if base.is_some() && base.as_deref() == event_id_of(&event) {
            // The homeserver's state already has it.
            self.0.remove(&key);
            return;
        }
        self.0.insert(key, (event, base));
    }

    fn event_id_under(events: &[Value], key: &str) -> Option<String> {
        events
            .iter()
            .find(|e| state_key_of(e) == Some(key))
            .and_then(event_id_of)
            .map(str::to_owned)
    }

    /// The homeserver's state with the echoes that still stand put over it;
    /// the others are forgotten.
    fn over(&mut self, mut events: Vec<Value>) -> Vec<Value> {
        self.0
            .retain(|key, (_, base)| Self::event_id_under(&events, key) == *base);
        for (key, (echo, _)) in &self.0 {
            events.retain(|e| state_key_of(e) != Some(key.as_str()));
            events.push(echo.clone());
        }
        events
    }
}

fn state_event_of(event: &Value) -> Option<RoomStateEvent> {
    Some(RoomStateEvent {
        state_key: event.get("state_key")?.as_str()?.to_owned(),
        event_id: event
            .get("event_id")
            .and_then(Value::as_str)
            .map(str::to_owned),
        sender: event
            .get("sender")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        ts: event.get("origin_server_ts").and_then(Value::as_u64),
        content: event.get("content").cloned().unwrap_or(Value::Null),
    })
}

/// How long the room's details wait for the place of the fully-read marker.
const MARKER_WAIT: std::time::Duration = std::time::Duration::from_secs(2);

/// Where the fully-read marker `marker` lies in the room's own timeline
/// (`unread::jump_target`), or None when that is not known within
/// `MARKER_WAIT`: the room's event cache can wait behind other rooms' work,
/// and the rest of the details never waits for it.
async fn placed_marker(room: &Room, marker: OwnedEventId) -> Option<Option<OwnedEventId>> {
    let place = async {
        match crate::util::room_event_cache(room).await {
            Some((cache, _handles)) => unread::jump_target(room, &cache, Some(marker)).await,
            None => Some(marker),
        }
    };
    let wait = matrix_sdk::sleep::sleep(MARKER_WAIT);
    futures_util::pin_mut!(place, wait);
    match futures_util::future::select(place, wait).await {
        futures_util::future::Either::Left((placed, _)) => Some(placed),
        futures_util::future::Either::Right(_) => None,
    }
}

/// The room's details, and whether the place of its fully-read marker is
/// still to be found: until it is, the read receipt stands in for it.
async fn details(
    room: &Room,
    rules: &Arc<Rules>,
    book: &Book,
    told: &MembersTold,
    (kept, pins): (&Kept, &Pins),
) -> RoomDetails {
    let power_levels = match room
        .get_state_event(StateEventType::RoomPowerLevels, "")
        .await
    {
        Ok(Some(event)) => state_json(&event).and_then(|e| e.get("content").cloned()),
        _ => None,
    };
    let own_power_level = match room.get_user_power_level(room.own_user_id()).await {
        Ok(level) => power_level(level),
        Err(_) => Some(0),
    };
    // The `m.fully_read` marker, from the room's account data in the store,
    // as the room's own timeline places it (`unread::marker_in_main`). A
    // change to it comes with a sync, which touches the room.
    let fully_read = match room.account_data_static::<FullyReadEventContent>().await {
        Ok(Some(raw)) => raw.deserialize().ok().map(|event| event.content.event_id),
        _ => None,
    };
    let fully_read = kept.marker(room.room_id(), fully_read);
    // Without a marker, the read receipt (`unread::jump_target`).
    let receipt = || room.read_receipts().latest_active.map(|r| r.event_id);
    let (fully_read_event_id, unplaced) = match fully_read {
        None => (receipt(), false),
        Some(marker) => match placed_marker(room, marker).await {
            Some(placed) => (placed, false),
            None => {
                tracing::warn!(room = %room.room_id(), "the fully-read marker's place is not known yet");
                (receipt(), true)
            }
        },
    };
    let fully_read_event_id = fully_read_event_id.map(|marker| marker.to_string());
    RoomDetails {
        summary: summarize(room, rules, book, told).await,
        alt_aliases: room.alt_aliases().iter().map(|a| a.to_string()).collect(),
        version: room.version().map(|v| v.to_string()),
        creators: room
            .creators()
            .unwrap_or_default()
            .iter()
            .map(|u| u.to_string())
            .collect(),
        predecessor: room.predecessor_room().map(|p| p.room_id.to_string()),
        // The spec keeps the field for older clients and says not to rely on
        // it; where the homeserver wrote it, the old room opens there.
        #[allow(deprecated)]
        predecessor_event_id: room
            .create_content()
            .and_then(|content| content.predecessor?.event_id)
            .map(|event_id| event_id.to_string()),
        history_visibility: room.history_visibility().map(|h| h.to_string()),
        guest_access: Some(room.guest_access().to_string()),
        power_levels: power_levels.unwrap_or_else(|| Value::Object(Default::default())),
        own_power_level,
        pinned_event_ids: pins.shown(
            room.room_id(),
            room.pinned_event_ids()
                .unwrap_or_default()
                .iter()
                .map(|e| e.to_string())
                .collect(),
        ),
        fully_read_event_id,
        fully_read_pending: unplaced,
        members_loaded: room.are_members_synced(),
    }
}

impl Active {
    pub(super) async fn room_stream(&self, params: RoomParams, emitter: &Emitter) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let room_id = room.room_id().to_owned();
        // The room's info, and what changes its counts without changing
        // its info: thread replies, receipts, the rules.
        let info = room.subscribe_info().map(|_| ());
        let touches = self.touches().filter_map(move |touch| {
            let mine = match touch {
                Touch::Room(id) => id == room_id,
                Touch::All => true,
            };
            async move { mine.then_some(()) }
        });
        let changes = futures_util::stream::select(info, touches);
        futures_util::pin_mut!(changes);
        let mut last = None;
        loop {
            let undone = (&*self.kept, &self.pins);
            let mut details =
                details(&room, &self.rules(), &self.book, &self.members_told, undone).await;
            details.members_loaded = self.member_fetches.loaded(&room);
            let unplaced = details.fully_read_pending;
            if last.as_ref() != Some(&details) {
                emitter.snap(&details);
                last = Some(details);
            }
            if unplaced {
                // Look for the marker's place again soon, change or not.
                let next = changes.next();
                let soon = matrix_sdk::sleep::sleep(MARKER_WAIT);
                futures_util::pin_mut!(soon);
                if let futures_util::future::Either::Left((None, _)) =
                    futures_util::future::select(next, soon).await
                {
                    return Ok(());
                }
                continue;
            }
            if changes.next().await.is_none() {
                return Ok(());
            }
            // Changes come in bursts; one look covers a burst.
            while let Some(Some(())) = futures_util::FutureExt::now_or_never(changes.next()) {}
        }
    }

    /// Fetches the room's whole member list if it is not all here and was not
    /// fetched lately (`MembersFetched::next`). True once it is all here.
    ///
    /// What sends an encrypted message still loads the list on its own where
    /// it needs it to share the message's key (the SDK's part).
    pub(super) async fn fetch_members(&self, room: &Room, why: MembersFor) -> bool {
        if why.has(room) {
            return true;
        }
        let last = self.member_fetches.last(room, None);
        // One under way is waited for, and is this one's too.
        let mut last = last.lock().await;
        let started = Instant::now();
        if why.has(room) || last.is_some_and(|last| last.next(why) > started) {
            return why.has(room);
        }
        *last = Some(MembersFetched::given_up(started));
        // A connection that dropped is not the homeserver's answer.
        let mut resends = crate::error::RESENDS.iter();
        let moment = room.members_moment();
        let lists = AtomicU32::new(MEMBERS_KEY_LISTS);
        let (asked, fetched) = loop {
            let asked = Instant::now();
            let fetched = match why {
                MembersFor::Key(since) => {
                    let until = started + MEMBERS_KEY_WAITS;
                    // The second for a first one that went with a request from
                    // before an absence.
                    match room.load_members_for_check(since, &lists, until).await {
                        Ok(()) => room.load_members_for_check(since, &lists, until).await,
                        failed => failed,
                    }
                }
                _ => room.sync_members().await,
            };
            match fetched {
                Err(error) if crate::error::dropped_sdk(&error) => match resends.next() {
                    Some(pause) => {
                        let ran = Instant::now().saturating_duration_since(asked);
                        sleep(crate::error::resend_pause(*pause, ran)).await;
                    }
                    None => break (asked, Err(error)),
                },
                fetched => break (asked, fetched),
            }
        };
        // A key whose list came behind once more waits as after a failure.
        let behind = matches!(why, MembersFor::Key(_)) && !why.has(room);
        *last = Some(MembersFetched {
            refused: (fetched.as_ref())
                .is_err_and(|error| crate::error::refuses(&crate::error::from_sdk(error))),
            skipped: matches!(why, MembersFor::Call | MembersFor::Withheld),
            ..MembersFetched::since(asked, fetched.is_err() || behind)
        });
        match fetched {
            Ok(_) => {
                if room.members_usable_since(moment) {
                    self.members_told.listed(room.room_id(), asked);
                }
                let _ = self.member_fetches.came.send(room.room_id().to_owned());
            }
            Err(error) => {
                tracing::warn!(room = %room.room_id(), %error, "could not fetch the member list");
            }
        }
        why.has(room)
    }

    /// Reads the member event of `user`, whom the room's stored members lack
    /// although they are in it, as rarely as a list is fetched for `why`: what
    /// the homeserver answered once, it answers again.
    pub(super) async fn load_member(&self, room: &Room, user: &UserId, why: MembersFor) {
        let last = self.member_fetches.last(room, Some(user));
        // One under way is waited for, and is this one's too.
        let mut last = last.lock().await;
        let started = Instant::now();
        if super::reconcile::joined_known(room, user).await
            || last.is_some_and(|last| last.next(why) > started)
        {
            return;
        }
        // Someone the list does not have either is not looked for as soon again.
        let sought = last.is_some_and(|last| !last.failed);
        *last = Some(MembersFetched::given_up(started));
        let loaded = room.load_member(user).await;
        // A homeserver may not give the event whole, or not on its own.
        let withheld = match &loaded {
            Ok(read) => !read,
            Err(error) => crate::error::refused_with(error.as_client_api_error(), &[403, 404]),
        };
        *last = Some(MembersFetched::since(started, loaded.is_err() && !withheld));
        if withheld {
            room.mark_members_missing();
            let why = match why {
                MembersFor::Caller if sought => MembersFor::Lacking,
                MembersFor::Caller => MembersFor::Withheld,
                why => why,
            };
            let listed = self.fetch_members(room, why).await;
            if super::reconcile::joined_known(room, user).await {
                *last = None;
            } else if why == MembersFor::Withheld && !listed {
                *last = Some(MembersFetched::since(started, true));
            }
        } else if let Err(error) = loaded {
            tracing::debug!(room = %room.room_id(), %error, "could not read a member's event");
        } else {
            if super::reconcile::joined_known(room, user).await {
                // Whoever leaves and comes back is asked for anew.
                *last = None;
            }
            let _ = self.member_fetches.came.send(room.room_id().to_owned());
        }
    }

    /// Whether the member event of `user` may be read for `why` now.
    pub(super) fn member_due(&self, room: &Room, user: &UserId, why: MembersFor) -> bool {
        let last = self.member_fetches.last(room, Some(user));
        let last = last.try_lock();
        last.is_ok_and(|last| last.is_none_or(|last| last.next(why) <= Instant::now()))
    }

    /// Waits until the room's member list is to be fetched for `why`: for ever
    /// while the one there will do.
    pub(super) async fn members_wanted(&self, room: &Room, why: MembersFor) {
        if why.has(room) {
            std::future::pending::<()>().await;
        }
        match self.members_due(room, why) {
            Some(due) => sleep(due.saturating_duration_since(Instant::now())).await,
            // Fetched now, which `came` tells.
            None => sleep(MEMBERS_FAILED).await,
        }
    }

    /// When the room's member list may be fetched next for `why`; `None`
    /// while it is fetched.
    fn members_due(&self, room: &Room, why: MembersFor) -> Option<Instant> {
        let last = self.member_fetches.last(room, None);
        let last = *last.try_lock().ok()?;
        Some(last.map_or_else(Instant::now, |last| last.next(why)))
    }

    pub(super) async fn members_stream(&self, params: RoomParams, emitter: &Emitter) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let mut updates = room.subscribe_to_updates();
        let mut came = self.member_fetches.came.subscribe();
        let mut told = self.members_told.subscribe();
        // The members as stored, whose names and levels a sync changed.
        let mut stored = room.room_member_updates_sender.subscribe();
        let mut ignored = self.client.subscribe_to_ignore_user_list_changes();
        let mut rejoin = Rejoin::new(&self.client, room.room_id());
        let mut differ = KeyedDiffer::new();

        let keyed = |members: &[Member]| {
            members
                .iter()
                .map(|m| (m.user_id.clone(), m.clone()))
                .collect::<Vec<_>>()
        };

        // What is known comes first; the full list follows from the server.
        // Until it did, the stored list is only part of it (lazily loaded
        // members, or a list a gap left behind): the snapshot is partial,
        // so the UI keeps the members it shows, and a complete one follows
        // the fetch.
        let members = self.members_now(&room).await?;
        differ.reset(keyed(&members));
        let mut complete = room.are_members_synced();
        if complete {
            emitter.snap(&members);
        } else {
            emitter.snap_partial(&members);
        }
        // Sends the list as it is now: complete once it was fetched.
        let send = |differ: &mut KeyedDiffer<Member>, complete: &mut bool, members: Vec<Member>| {
            if !*complete && room.are_members_synced() {
                *complete = true;
                differ.reset(keyed(&members));
                emitter.snap(&members);
            } else {
                emitter.diff(&differ.update(keyed(&members)));
            }
        };

        if !complete {
            // The room is opening while its member list is fetched and
            // stored, and the members' devices asked for (see
            // `Active::note_opening`); not while the list is shown.
            let opening = self.note_opening(room.room_id());
            self.fetch_members(&room, MembersFor::Lacking).await;
            self.learn_member_devices(&room);
            drop(opening);
            let members = self.members_now(&room).await?;
            send(&mut differ, &mut complete, members);
        } else {
            self.learn_member_devices(&room);
        }

        // Whether a sync skipped part of the room since the list was all here.
        let mut skipped = !room.are_members_synced();
        loop {
            // The stored list falls behind in two ways. After a sync with a
            // gap nothing says who came or left meanwhile: the list is
            // fetched again soon (`MembersFor::Lacking`). And some
            // homeservers show a membership change in the timeline without
            // sending the state that goes with it: it is shown from there
            // (`Active::members_now`), and the list fetched again rarely.
            // Marked missing it stays, so that nothing that must know every
            // member goes by it.
            let why = if skipped {
                MembersFor::Lacking
            } else {
                MembersFor::ItsOwn
            };
            // A homeserver that refuses the list is not asked again and again.
            let refused = self.member_fetches.refused(&room);
            if !refused {
                rejoin.asking();
            }
            let of_another = |changed: std::result::Result<OwnedRoomId, RecvError>| {
                changed.is_ok_and(|changed| changed != room.room_id())
            };
            // Only what changes a member has the list read again: a large
            // room's takes long, and most of what a sync brings is messages.
            tokio::select! {
                update = updates.recv() => match update {
                    Ok(RoomUpdate::Joined { updates, .. }) => {
                        skipped |= updates.timeline.limited;
                        // A deletion takes the name out of a member event.
                        let deletes = |event: &TimelineEvent| {
                            event.raw().get_field::<String>("type").ok().flatten().as_deref()
                                == Some("m.room.redaction")
                        };
                        if !updates.timeline.limited
                            && !updates.timeline.events.iter().any(deletes)
                        {
                            continue;
                        }
                    }
                    Err(RecvError::Lagged(_)) => skipped = true,
                    Ok(_) => {}
                    Err(RecvError::Closed) => return Ok(()),
                },
                changed = stored.recv() => if matches!(changed, Err(RecvError::Closed)) {
                    return Ok(());
                },
                Some(_) = ignored.next() => {}
                changed = came.recv() => if of_another(changed) {
                    continue;
                },
                changed = told.recv() => if of_another(changed.map(|changed| changed.room_id)) {
                    continue;
                },
                () = self.members_wanted(&room, why), if !refused => {}
                () = rejoin.joined(), if refused => {
                    self.member_fetches.left(room.room_id());
                }
            }
            let why = if skipped {
                MembersFor::Lacking
            } else {
                MembersFor::ItsOwn
            };
            if !room.are_members_synced()
                && !self.member_fetches.refused(&room)
                && self.fetch_members(&room, why).await
            {
                self.learn_member_devices(&room);
            }
            if room.are_members_synced() {
                skipped = false;
            }
            // What was told until now is in what is read now.
            crate::util::drain(&mut stored);
            crate::util::drain(&mut came);
            crate::util::drain(&mut told);
            let members = self.members_now(&room).await?;
            send(&mut differ, &mut complete, members);
        }
    }

    pub(super) async fn room_state_stream(
        &self,
        params: RoomStateParams,
        emitter: &Emitter,
    ) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let mut updates = room.subscribe_to_updates();
        let mut differ = KeyedDiffer::new();
        let event_type = StateEventType::from(params.event_type.as_str());

        let stored = |room: Room, event_type: StateEventType| async move {
            let events = room
                .get_state_events(event_type)
                .await
                .context("reading room state")?;
            Ok::<_, BackendError>(events.iter().filter_map(state_json).collect::<Vec<_>>())
        };
        let keyed = |events: Vec<Value>| {
            events
                .iter()
                .filter_map(state_event_of)
                .map(|e| (e.state_key.clone(), e))
                .collect::<Vec<_>>()
        };

        // The store is the whole state of a type the sync carries. State of
        // another type is asked of the homeserver, and kept here from then
        // on: the SDK stores no state it did not ask for. Until the
        // homeserver answers, the stream starts from what the store has and
        // what this run learned before (`state_cache`), as a partial
        // snapshot, so the UI keeps what it shows; the complete snapshot
        // follows the answer. While asking fails, what is known stays, and
        // the homeserver is asked again after a while.
        let unsynced = !SYNCED_STATE.contains(&params.event_type.as_str());
        let mut sent = self.state_sent.subscribe();
        let now_ms = || u64::from(MilliSecondsSinceUnixEpoch::now().0);
        let (mut known, mut complete) = if unsynced {
            self.known_state(&room, &params.event_type)
        } else {
            (Vec::new(), true)
        };
        let events = keyed(merge_state(
            stored(room.clone(), event_type.clone()).await?,
            &known,
        ));
        differ.reset(events.clone());
        let first = events.into_iter().map(|(_, e)| e).collect::<Vec<_>>();
        if complete {
            emitter.snap(&first);
        } else {
            emitter.snap_partial(&first);
        }
        let mut fetched_at = MilliSecondsSinceUnixEpoch::now();
        // When to ask the homeserver again, and how many times in a row
        // asking failed.
        let mut retry_at: Option<u64> = None;
        let mut failures = 0;
        let again_at = |fetched_at: MilliSecondsSinceUnixEpoch| {
            u64::from(fetched_at.0) + STATE_REFETCH_AFTER_MS
        };
        if !complete {
            match self
                .try_fetch_state_since(&room, &params.event_type, STATE_CACHE_MS, true)
                .await
            {
                Ok(fetched) => {
                    known = fetched;
                    complete = true;
                    let merged = keyed(merge_state(
                        stored(room.clone(), event_type.clone()).await?,
                        &known,
                    ));
                    differ.reset(merged.clone());
                    emitter.snap(&merged.into_iter().map(|(_, e)| e).collect::<Vec<_>>());
                }
                Err(error) => {
                    tracing::debug!(room_id = %room.room_id(), event_type = %params.event_type, %error, "could not fetch room state");
                    retry_at = Some(state_retry_at(now_ms(), failures));
                    failures += 1;
                }
            }
        }
        // What this device set itself, by state key, shown until the
        // homeserver's state for that key is no longer what it was then.
        let mut echoes = Echoes::default();

        loop {
            let retry_in = retry_at.map(|at| Duration::from_millis(at.saturating_sub(now_ms())));
            // Set when the homeserver answered after the stream told the UI
            // only part of the state: the UI is told all of it again.
            let mut settled = false;
            tokio::select! {
                update = updates.recv() => match update {
                    Ok(RoomUpdate::Joined { updates, .. }) if unsynced => {
                        // A change goes by in the timeline like any event,
                        // and so does a redaction of one.
                        for event in &updates.timeline.events {
                            let Some(event) = raw_value(event.raw()) else {
                                continue;
                            };
                            if event["type"] == params.event_type.as_str() {
                                upsert_state(&mut known, event);
                            } else if event["type"] == "m.room.redaction" {
                                redact_state(&mut known, &event);
                            }
                        }
                        // After a gap one may have gone by unseen: the
                        // homeserver is asked again, though not at every gap
                        // of a busy room.
                        let now = MilliSecondsSinceUnixEpoch::now();
                        let waited = u64::from(now.0).saturating_sub(u64::from(fetched_at.0));
                        if updates.timeline.limited && waited >= STATE_REFETCH_AFTER_MS {
                            fetched_at = now;
                            match self
                                .try_fetch_state_since(&room, &params.event_type, 0, true)
                                .await
                            {
                                Ok(fetched) => {
                                    known = fetched;
                                    retry_at = None;
                                    failures = 0;
                                    settled = !complete;
                                }
                                // What was known stays until an answer comes.
                                Err(_) => {
                                    retry_at = Some(state_retry_at(now_ms(), failures));
                                    failures += 1;
                                }
                            }
                        } else if updates.timeline.limited {
                            // Asked a moment ago: once for all the gaps until
                            // it may be asked again.
                            retry_at.get_or_insert(again_at(fetched_at));
                        }
                    }
                    // What was missed may have held one, as a gap may.
                    Err(RecvError::Lagged(_)) if unsynced => {
                        retry_at.get_or_insert(again_at(fetched_at));
                    }
                    Ok(_) | Err(RecvError::Lagged(_)) => {}
                    Err(RecvError::Closed) => return Ok(()),
                },
                // What this device set itself is known before the sync says so.
                change = sent.recv() => match change {
                    Ok((room_id, event))
                        if room_id == room.room_id()
                            && event["type"] == params.event_type.as_str() =>
                    {
                        let current =
                            merge_state(stored(room.clone(), event_type.clone()).await?, &known);
                        echoes.add(event, &current);
                    }
                    Ok(_) | Err(RecvError::Lagged(_)) => continue,
                    Err(RecvError::Closed) => return Ok(()),
                },
                () = sleep(retry_in.unwrap_or_default()), if retry_in.is_some() => {
                    // Left meanwhile: nothing is asked, and what is known stays.
                    if room.state() != RoomState::Joined {
                        retry_at = None;
                        continue;
                    }
                    fetched_at = MilliSecondsSinceUnixEpoch::now();
                    match self
                        .try_fetch_state_since(&room, &params.event_type, 0, true)
                        .await
                    {
                        Ok(fetched) => {
                            known = fetched;
                            retry_at = None;
                            failures = 0;
                            settled = !complete;
                        }
                        Err(error) => {
                            tracing::debug!(room_id = %room.room_id(), event_type = %params.event_type, %error, "could not fetch room state");
                            retry_at = Some(state_retry_at(now_ms(), failures));
                            failures += 1;
                            continue;
                        }
                    }
                }
            }
            if unsynced {
                self.remember_state(room.room_id(), &params.event_type, &known);
            }
            let merged = keyed(echoes.over(merge_state(
                stored(room.clone(), event_type.clone()).await?,
                &known,
            )));
            if settled {
                complete = true;
                differ.reset(merged.clone());
                emitter.snap(&merged.into_iter().map(|(_, e)| e).collect::<Vec<_>>());
                continue;
            }
            let ops = differ.update(merged);
            if !ops.is_empty() {
                emitter.diff(&ops);
            }
        }
    }

    /// What this run knows of a room's state of a type the sync does not
    /// carry, whatever its age, and whether it is the homeserver's whole
    /// answer of less than `STATE_CACHE_MS` ago.
    fn known_state(&self, room: &Room, event_type: &str) -> (Vec<Value>, bool) {
        let key = (room.room_id().to_owned(), event_type.to_owned());
        let cache = self.state_cache.lock().unwrap();
        let entry = cache.get(&key);
        let now = u64::from(MilliSecondsSinceUnixEpoch::now().0);
        match fresh_state(entry, now, STATE_CACHE_MS, true) {
            Some(events) => (events, true),
            None => (
                entry
                    .map(|(_, events, _)| events.clone())
                    .unwrap_or_default(),
                false,
            ),
        }
    }

    /// Keeps what a stream learned of a room's state for the next one.
    fn remember_state(&self, room_id: &RoomId, event_type: &str, events: &[Value]) {
        let mut cache = self.state_cache.lock().unwrap();
        if let Some(entry) = cache.get_mut(&(room_id.to_owned(), event_type.to_owned())) {
            remember(entry, events);
        }
    }

    /// Asks the homeserver for a room's state of one type, for the types the
    /// sync does not carry: empty for the others, and when the homeserver
    /// does not answer.
    async fn fetch_state(&self, room: &Room, event_type: &str) -> Vec<Value> {
        self.fetch_state_since(room, event_type, STATE_CACHE_MS)
            .await
    }

    /// Like `fetch_state`, with what was fetched less than `max_age_ms` ago
    /// taken from the cache: opening a room opens the state of its spaces
    /// too, and switching rooms would otherwise ask for it every time.
    async fn fetch_state_since(
        &self,
        room: &Room,
        event_type: &str,
        max_age_ms: u64,
    ) -> Vec<Value> {
        self.try_fetch_state_since(room, event_type, max_age_ms, false)
            .await
            .unwrap_or_else(|error| {
                tracing::debug!(room_id = %room.room_id(), event_type, %error, "could not fetch room state");
                Vec::new()
            })
    }

    /// Like `fetch_state_since`, saying when the homeserver could not be
    /// asked. With `strict`, an answer that leaves the room out counts as
    /// such too, rather than as a room without state of the type.
    async fn try_fetch_state_since(
        &self,
        room: &Room,
        event_type: &str,
        max_age_ms: u64,
        strict: bool,
    ) -> std::result::Result<Vec<Value>, String> {
        if SYNCED_STATE.contains(&event_type) || room.state() != RoomState::Joined {
            return Ok(Vec::new());
        }
        let key = (room.room_id().to_owned(), event_type.to_owned());
        let now = u64::from(MilliSecondsSinceUnixEpoch::now().0);
        if let Some(events) = fresh_state(
            self.state_cache.lock().unwrap().get(&key),
            now,
            max_age_ms,
            strict,
        ) {
            return Ok(events);
        }
        let moved = self.states_moved(room.room_id());
        // A sync request of its own, for this room and this type alone: the
        // only request that returns the state of one type under every key.
        let room_id = room.room_id().to_string();
        let mut subscriptions = serde_json::Map::new();
        subscriptions.insert(
            room_id.clone(),
            serde_json::json!({ "required_state": [[event_type, "*"]], "timeline_limit": 0 }),
        );
        let request = RawRequestParams {
            method: "POST".to_owned(),
            path: SLIDING_SYNC_PATH.to_owned(),
            query: Some(vec![("timeout".to_owned(), "0".to_owned())]),
            body: Some(serde_json::json!({
                "conn_id": STATE_CONNECTION,
                "lists": {},
                "room_subscriptions": subscriptions,
            })),
        };
        let response = self
            .raw_request(request)
            .await
            .map_err(|error| error.message)?;
        let answered = response.pointer(&format!(
            "/rooms/{}",
            room_id.replace('~', "~0").replace('/', "~1")
        ));
        if strict && answered.is_none() {
            return Err("the homeserver left the room out of its answer".to_owned());
        }
        let events: Vec<Value> = answered
            .and_then(|room| room.get("required_state"))
            .and_then(Value::as_array)
            .map(|events| {
                events
                    .iter()
                    .filter(|event| event["type"] == event_type)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        let mut cache = self.state_cache.lock().unwrap();
        // The room changed meanwhile, after the answer was made or before:
        // it is asked about again the next time.
        let at = match self.states_moved(room.room_id()) == moved {
            true => now,
            false => 0,
        };
        insert_state(&mut cache, key, at, events.clone(), answered.is_some());
        Ok(events)
    }

    /// Changes each time a sync brought something that the state kept of the
    /// room goes by ([`follow_states`]).
    fn states_moved(&self, room_id: &RoomId) -> u64 {
        let moved = self.states_moved.lock().unwrap();
        moved.get(room_id).copied().unwrap_or_default()
    }

    pub(super) async fn typing_stream(&self, params: RoomParams, emitter: &Emitter) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let room_id = room.room_id().as_str();
        let mut changed = self.typing_now.subscribe();
        // Partial while this run cannot say, so the UI keeps what it shows
        // until it can (see `typers`).
        let mut shown = self.typing_now.open(room_id);
        match &shown {
            Some(now) => emitter.snap(now),
            None => emitter.snap_partial(&Vec::<String>::new()),
        }
        while changed.changed().await.is_ok() {
            let now = self.typing_now.shown(room_id);
            if let Some(now) = now.filter(|now| shown.as_ref() != Some(now)) {
                emitter.snap(&now);
                shown = Some(now);
            }
        }
        Ok(())
    }

    pub(super) async fn typing_rooms_stream(&self, emitter: &Emitter) -> Result<()> {
        use super::typers::{ListOut, ListStream};
        let mut changed = self.typing_now.subscribe();
        let typing = |room_id: String, user_ids: Vec<String>| RoomTyping { room_id, user_ids };
        // Partial while the run vouches for what the rows showed before it
        // (see `typers`).
        let send = |out: Vec<ListOut>| {
            let mut ops = Vec::new();
            for out in out {
                match out {
                    ListOut::Snap { rooms, partial } => {
                        let rooms: Vec<RoomTyping> =
                            rooms.into_iter().map(|(r, u)| typing(r, u)).collect();
                        if partial {
                            emitter.snap_partial(&rooms);
                        } else {
                            emitter.snap(&rooms);
                        }
                    }
                    ListOut::Upsert(room_id, user_ids) => ops.push(KeyedOp::Upsert {
                        value: typing(room_id, user_ids),
                    }),
                    ListOut::Remove(key) => ops.push(KeyedOp::Remove { key }),
                }
            }
            emitter.diff(&ops);
        };
        let (rooms, heard) = self.typing_now.room_list();
        let (mut list, out) = ListStream::open(rooms, heard);
        send(out);
        while changed.changed().await.is_ok() {
            let (rooms, heard) = self.typing_now.room_list();
            send(list.next(rooms, heard));
        }
        Ok(())
    }

    pub(super) async fn account_data(&self, params: &AccountDataParams) -> Result<Option<Json>> {
        match &params.room_id {
            None => {
                let event_type = GlobalAccountDataEventType::from(params.event_type.as_str());
                let raw = self
                    .client
                    .account()
                    .account_data_raw(event_type)
                    .await
                    .context("reading account data")?;
                Ok(raw.as_ref().and_then(raw_value))
            }
            Some(room_id) => {
                let room = self.room(room_id)?;
                let event_type = RoomAccountDataEventType::from(params.event_type.as_str());
                let raw = room
                    .account_data(event_type)
                    .await
                    .context("reading room account data")?;
                Ok(raw
                    .as_ref()
                    .and_then(raw_value)
                    .and_then(|event| event.get("content").cloned()))
            }
        }
    }

    pub(super) async fn account_data_stream(
        &self,
        params: AccountDataParams,
        emitter: &Emitter,
    ) -> Result<()> {
        if params.room_id.is_none()
            && let Some(list) = list_of(&params.event_type)
        {
            let after_sync = params.after_sync == Some(true);
            return self.arranged_stream(list, after_sync, emitter).await;
        }
        // The handlers pass on the content of each event of this type the
        // sync brings: the handler may run before the store has it, so the
        // store is read for the first answer only.
        let (changed, mut changes) = mpsc::unbounded_channel::<Option<Json>>();
        let wanted = params.event_type.clone();
        let content_of = move |raw: &RawEvent| {
            let event = serde_json::from_str::<Value>(raw.get()).ok()?;
            (event.get("type").and_then(Value::as_str) == Some(wanted.as_str()))
                .then(|| event.get("content").cloned())
        };
        let handle = match &params.room_id {
            None => {
                self.client
                    .add_event_handler(move |_: AnyGlobalAccountDataEvent, raw: RawEvent| {
                        if let Some(content) = content_of(&raw) {
                            let _ = changed.send(content);
                        }
                        async {}
                    })
            }
            Some(room_id) => {
                let room_id = Self::room_id(room_id)?;
                self.client.add_room_event_handler(
                    &room_id,
                    move |_: AnyRoomAccountDataEvent, raw: RawEvent| {
                        if let Some(content) = content_of(&raw) {
                            let _ = changed.send(content);
                        }
                        async {}
                    },
                )
            }
        };
        let _guard = self.client.event_handler_drop_guard(handle);
        // What this backend writes of the type, for any page of it (another
        // window of the app, a browser tab): shown at once, as the page that
        // wrote it shows it, until the sync brings the type again.
        let mut written = self.account_data_written.subscribe();
        let room = params
            .room_id
            .as_deref()
            .and_then(|room_id| OwnedRoomId::try_from(room_id).ok());

        // The handler is in place first, so nothing that arrives meanwhile is
        // missed; the read below sees it anyway.
        if params.after_sync == Some(true) {
            self.first_sync().await;
        }

        let mut current = self.account_data(&params).await?;
        let mut last = None;
        loop {
            if last.as_ref() != Some(&current) {
                emitter.snap(&current);
                last = Some(current.clone());
            }
            tokio::select! {
                change = changes.recv() => match change {
                    // What the sync brought, the write's answer or newer.
                    Some(content) => current = content,
                    None => return Ok(()),
                },
                write = written.recv() => match write {
                    Ok((written_room, event_type, content)) => {
                        if written_room == room && event_type == params.event_type {
                            current = Some(content);
                        }
                    }
                    Err(RecvError::Lagged(_)) => {}
                    Err(RecvError::Closed) => return Ok(()),
                },
            }
        }
    }

    /// The room or space of an account data request, which must be one the
    /// device knows; `None` for global account data.
    fn account_data_room(&self, params: &ListAccountDataParams) -> Result<Option<OwnedRoomId>> {
        params
            .room_id
            .as_deref()
            .map(|room_id| Ok(self.room(room_id)?.room_id().to_owned()))
            .transpose()
    }

    pub(super) async fn list_account_data(
        &self,
        params: ListAccountDataParams,
    ) -> Result<Vec<AccountDataEntry>> {
        let room_id = self.account_data_room(&params)?;
        stored_account_data(&self.client, room_id.as_deref()).await
    }

    pub(super) async fn account_data_events_stream(
        &self,
        params: ListAccountDataParams,
        emitter: &Emitter,
    ) -> Result<()> {
        let room_id = self.account_data_room(&params)?;
        // The handlers pass on the type and content the sync brought; the
        // rest is read from the store again, the same way as the snapshot.
        // A handler may run before the store has its event, so what it
        // brought is laid over the store until the store has it too.
        let (changed, mut changes) = mpsc::unbounded_channel::<Option<(String, Json)>>();
        let type_of = |raw: &RawEvent| {
            let event = serde_json::from_str::<Value>(raw.get()).ok()?;
            let event_type = event.get("type")?.as_str()?.to_owned();
            Some((
                event_type,
                event.get("content").cloned().unwrap_or(Value::Null),
            ))
        };
        let handle = match &room_id {
            None => {
                self.client
                    .add_event_handler(move |_: AnyGlobalAccountDataEvent, raw: RawEvent| {
                        let _ = changed.send(type_of(&raw));
                        async {}
                    })
            }
            Some(room_id) => self.client.add_room_event_handler(
                room_id,
                move |_: AnyRoomAccountDataEvent, raw: RawEvent| {
                    let _ = changed.send(type_of(&raw));
                    async {}
                },
            ),
        };
        let _guard = self.client.event_handler_drop_guard(handle);
        let mut written = self.account_data_written.subscribe();

        // The newest content of a type known here before the store has it:
        // what this device wrote, until the sync brings that type again (the
        // homeserver's answer to the write, or a newer one), then what the
        // sync brought.
        let mut echoes = HashMap::<String, Json>::new();
        let keyed = |entries: Vec<AccountDataEntry>| {
            entries
                .into_iter()
                .map(|entry| (entry.event_type.clone(), entry))
                .collect::<Vec<_>>()
        };
        let mut differ = KeyedDiffer::new();
        let entries = stored_account_data(&self.client, room_id.as_deref()).await?;
        differ.reset(keyed(entries.clone()));
        emitter.snap(&entries);

        loop {
            tokio::select! {
                change = changes.recv() => {
                    let Some(event_type) = change else {
                        return Ok(());
                    };
                    let mut synced = vec![event_type];
                    while let Ok(event_type) = changes.try_recv() {
                        synced.push(event_type);
                    }
                    for (event_type, content) in synced.into_iter().flatten() {
                        echoes.insert(event_type, content);
                    }
                }
                write = written.recv() => match write {
                    Ok((room, event_type, content)) => {
                        if room != room_id {
                            continue;
                        }
                        echoes.insert(event_type, content);
                    }
                    Err(RecvError::Lagged(_)) => {}
                    Err(RecvError::Closed) => return Ok(()),
                },
            }
            let mut entries = stored_account_data(&self.client, room_id.as_deref()).await?;
            // An echo the store has caught up with is no longer needed.
            echoes.retain(|event_type, content| {
                !entries
                    .iter()
                    .any(|entry| entry.event_type == *event_type && entry.content == *content)
            });
            for (event_type, content) in &echoes {
                entries.retain(|entry| entry.event_type != *event_type);
                entries.push(AccountDataEntry {
                    event_type: event_type.clone(),
                    content: content.clone(),
                });
            }
            let ops = differ.update(keyed(entries));
            if !ops.is_empty() {
                emitter.diff(&ops);
            }
        }
    }

    pub(super) async fn set_account_data(&self, params: SetAccountDataParams) -> Result<()> {
        let content =
            serde_json::value::to_raw_value(&params.content).context("account data content")?;
        match &params.room_id {
            None => {
                self.client
                    .account()
                    .set_account_data_raw(
                        params.event_type.as_str().into(),
                        Raw::from_json(content),
                    )
                    .await
                    .context("writing account data")?;
            }
            Some(room_id) => {
                let room = self.room(room_id)?;
                // Marked unread or not by the user: it shows at once.
                let mark = match params.event_type.as_str() {
                    "m.marked_unread" => {
                        let unread = params.content["unread"] == true;
                        if unread {
                            self.kept.marked_unread(room.room_id());
                        }
                        self.book.mark_here(&room, unread)
                    }
                    _ => None,
                };
                room.set_account_data_raw(
                    params.event_type.as_str().into(),
                    Raw::from_json(content),
                )
                .await
                .context("writing room account data")?;
                if let Some(mark) = mark {
                    mark.taken();
                }
            }
        }
        let room_id = params
            .room_id
            .as_deref()
            .and_then(|room_id| OwnedRoomId::try_from(room_id).ok());
        if room_id.is_none()
            && params.event_type == super::crypto::KEY_BACKUP
            && params.content["enabled"] == false
        {
            self.restoring.clear_recovery_error();
        }
        if room_id.is_none()
            && let Some(list) = list_of(&params.event_type)
        {
            self.arranged.written(list, params.content.clone());
        }
        let _ = self
            .account_data_written
            .send((room_id, params.event_type, params.content));
        Ok(())
    }

    pub(super) async fn create(&self, params: CreateRoomParams) -> Result<RoomIdResult> {
        // The request body is passed through as it is, so every option of
        // the endpoint is available without the protocol naming each one.
        // A direct chat is also recorded as one in the account's data, which
        // the homeserver does not do.
        let direct_with: Vec<OwnedUserId> =
            if params.request.get("is_direct").and_then(Value::as_bool) == Some(true) {
                params
                    .request
                    .get("invite")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|user| UserId::parse(user.as_str()?).ok())
                    .collect()
            } else {
                Vec::new()
            };
        let encrypted = creates_encrypted(&params.request);
        // Sent once; a lost answer is never sent again to find the room it
        // made, which could make a second room.
        let response = self
            .raw_request(RawRequestParams {
                method: "POST".to_owned(),
                path: "/_matrix/client/v3/createRoom".to_owned(),
                query: None,
                body: Some(params.request),
            })
            .await?;
        let room_id = response
            .get("room_id")
            .and_then(Value::as_str)
            .ok_or_else(|| BackendError::internal("the homeserver returned no room ID"))?;
        let id = Self::room_id(room_id)?;
        // A room created encrypted never gets plaintext from this device,
        // from the moment its ID is known, before anything else is done with
        // it; any room created here is given its settle time before the
        // homeserver's "not encrypted" counts (`Client::room_created_here`).
        // The creation is reported only once the store keeps that: a room
        // reported created and not kept could get plaintext after a
        // restart. Memory holds it either way, and stores it again before
        // each send.
        self.record_created_room(&id, encrypted).await?;
        if !direct_with.is_empty()
            && let Err(error) = self.client.account().mark_as_dm(&id, &direct_with).await
        {
            tracing::warn!(room = %id, %error, "could not record the room as a direct chat");
        }
        Ok(RoomIdResult {
            room_id: room_id.to_owned(),
        })
    }

    /// What this device keeps of a room it just created: that it must be
    /// encrypted, if it was created so, stored before the creation is
    /// reported (memory holds it either way); and when it was made, for its
    /// settle time.
    pub(super) async fn record_created_room(&self, id: &RoomId, encrypted: bool) -> Result<()> {
        if encrypted {
            self.client
                .require_room_encryption(id)
                .await
                .map_err(|error| {
                    BackendError::new(
                        ErrorCode::Storage,
                        format!(
                            "the room was created, but this device could not record that it \
                             is encrypted: {error}"
                        ),
                    )
                })?;
        }
        if let Err(error) = self.client.room_created_here(id).await {
            tracing::warn!(room = %id, %error, "could not store when the new room was created");
        }
        Ok(())
    }

    pub(super) async fn join(self: &Arc<Self>, params: JoinParams) -> Result<RoomIdResult> {
        let _writing = self.membership_write().await?;
        let target = OwnedRoomOrAliasId::try_from(params.id_or_alias.as_str())
            .map_err(|e| BackendError::bad_request(format!("room ID or alias: {e}")))?;
        let via: Vec<OwnedServerName> = params
            .via
            .iter()
            .map(|s| OwnedServerName::try_from(s.as_str()))
            .collect::<std::result::Result<_, _>>()
            .map_err(|e| BackendError::bad_request(format!("via: {e}")))?;
        // A join waits for a forget of the room under way, and the forget
        // for it: the homeserver never has the two at once. An alias is
        // resolved first, and the room it names is joined by its ID under
        // that room's lock.
        let (room_id, via) = match <&RoomId>::try_from(target.as_str()) {
            Ok(room_id) => (room_id.to_owned(), via),
            Err(_) => {
                let alias = <&RoomAliasId>::try_from(target.as_str())
                    .map_err(|e| BackendError::bad_request(format!("room alias: {e}")))?;
                let resolved = self
                    .client
                    .resolve_room_alias(alias)
                    .await
                    .context("looking up the room's address")?;
                // The servers asked for first, then those the alias's
                // homeserver names.
                let mut servers = via;
                for server in resolved.servers {
                    if !servers.contains(&server) {
                        servers.push(server);
                    }
                }
                (resolved.room_id, servers)
            }
        };
        let lock = membership_lock(&self.user_id, &room_id);
        let _held = lock.lock().await;
        let since: u64 = matrix_sdk::ruma::MilliSecondsSinceUnixEpoch::now()
            .get()
            .into();
        let was_joined = |room: Room| room.state() == RoomState::Joined;
        let anew = !self.client.get_room(&room_id).is_some_and(was_joined);
        self.note_membership_action(&room_id);
        let joined = self
            .client
            .join_room_by_id_or_alias(<&RoomOrAliasId>::from(&*room_id), &via)
            .await;
        self.note_membership_action(&room_id);
        let room = joined.context("joining")?;
        if anew {
            self.member_fetches.joined_anew(&room_id);
        }
        // What the room held before the join comes through no sync, or
        // not on every homeserver: it is read once.
        self.read_after_join(room.room_id(), super::joined::Join::Local { since });
        // The room takes text again from here, under a new cut.
        self.search_joined_here(room.room_id().as_str()).await;
        Ok(RoomIdResult {
            room_id: room.room_id().to_string(),
        })
    }

    pub(super) async fn leave(&self, params: RoomParams) -> Result<()> {
        let _writing = self.membership_write().await?;
        let room = self.room(&params.room_id)?;
        self.note_membership_action(room.room_id());
        let left = room.leave().await;
        self.note_membership_action(room.room_id());
        left.context("leaving")
    }

    /// Forgets a room the account left. Nothing of it stays searchable on
    /// this device: before the homeserver is asked, the search index closes
    /// the room to text, deletes what it has of it and writes that out of
    /// its files, recording the forget as not confirmed
    /// (`search_forget_closing`). Should anything stop after that, the
    /// forget is asked again at the next start (`forget_again`); before it,
    /// nothing was done and the caller tries again. One forget or join of a
    /// room at a time.
    pub(super) async fn forget(&self, params: RoomParams) -> Result<()> {
        let _writing = self.membership_write().await?;
        let room_id = Active::room_id(&params.room_id)?;
        let lock = membership_lock(&self.user_id, &room_id);
        let _held = lock.lock().await;
        self.forget_held(&room_id, false).await
    }

    /// `again` for a forget recorded earlier: a room the SDK no longer has
    /// was forgotten by the homeserver after that record. Asked first, a
    /// room unknown here says nothing of the account's membership, and
    /// nothing is done.
    async fn forget_held(&self, room_id: &RoomId, again: bool) -> Result<()> {
        let Some(room) = self.client.get_room(room_id) else {
            if !again {
                return Err(BackendError::bad_request("the room is not known here"));
            }
            // Gone from the SDK's stores since the forget was recorded: the
            // homeserver forgot it, and only the index may still hold
            // something of it.
            self.search_forget_closing(room_id.as_str()).await?;
            self.search_forget_sent(room_id.as_str()).await;
            return Ok(());
        };
        if !matches!(room.state(), RoomState::Left | RoomState::Banned) {
            return Err(BackendError::bad_request(
                "only a room the account left can be forgotten",
            ));
        }
        self.search_forget_closing(room_id.as_str()).await?;
        self.note_membership_action(room.room_id());
        let forgotten = room.forget().await;
        self.note_membership_action(room.room_id());
        // An answer lost on the way is asked again at the next start: the
        // room stays closed meanwhile, and what it held is gone already.
        forgotten.context("forgetting the room")?;
        self.search_forget_sent(room_id.as_str()).await;
        Ok(())
    }

    /// Asks again the forgets recorded and not confirmed. A room the
    /// account is in again, or invited to, keeps what it has: the record
    /// goes, and the room is never deleted again for it.
    pub(super) async fn forget_again(&self) -> Result<()> {
        for room_id in self.search_forgets_waiting().await? {
            let Ok(room_id) = Active::room_id(&room_id) else {
                continue;
            };
            // Taken before the room's lock, as a join and a forget do. Once
            // the account stopped, the rest wait for the next start.
            let Ok(_writing) = self.membership_write().await else {
                return Ok(());
            };
            let lock = membership_lock(&self.user_id, &room_id);
            let _held = lock.lock().await;
            let left = self
                .client
                .get_room(&room_id)
                .is_none_or(|room| matches!(room.state(), RoomState::Left | RoomState::Banned));
            if !left {
                self.search_forget_sent(room_id.as_str()).await;
                continue;
            }
            if let Err(error) = self.forget_held(&room_id, true).await {
                tracing::warn!(%room_id, ?error, "could not finish forgetting a room; asked again at the next start");
            }
        }
        Ok(())
    }

    pub(super) async fn invite(&self, params: MemberActionParams) -> Result<InviteResult> {
        // Shares the keys of the room's history with the invitee once the
        // invite is taken, when the room's history is visible to them
        // (MSC4268). If only that part fails, the invite stands.
        let history = match self
            .room(&params.room_id)?
            .invite_user_sharing_history(&user_id(&params.user_id)?, params.reason.as_deref())
            .await
        {
            Ok(InviteHistory::Off | InviteHistory::NotShared(HistoryNotShared::NotVisible)) => None,
            Ok(InviteHistory::NotShared(HistoryNotShared::NoKeys)) => Some(HistoryShare::NoKeys),
            Ok(InviteHistory::NotShared(why)) => Some(HistoryShare::Failed {
                error: why.to_string(),
            }),
            Ok(InviteHistory::Sent(devices)) => Some(HistoryShare::Sent {
                devices: crate::util::clamp_u32(devices),
            }),
            Err(matrix_sdk::Error::InvitedWithoutHistory(error)) => {
                tracing::warn!(%error, "invited, but the room's history was not shared");
                Some(history_share(Err(*error)))
            }
            Err(error) => return Err(error).context("inviting"),
        };
        Ok(InviteResult { history })
    }

    pub(super) async fn share_history(&self, params: MemberParams) -> Result<HistoryShare> {
        let shared = self
            .room(&params.room_id)?
            .share_history_with(&user_id(&params.user_id)?)
            .await;
        if let Err(error) = &shared {
            tracing::warn!(%error, "the room's history was not shared");
        }
        Ok(history_share(shared))
    }

    pub(super) async fn kick(&self, params: MemberActionParams) -> Result<()> {
        self.room(&params.room_id)?
            .kick_user(&user_id(&params.user_id)?, params.reason.as_deref())
            .await
            .context("removing the member")
    }

    pub(super) async fn ban(&self, params: MemberActionParams) -> Result<()> {
        self.room(&params.room_id)?
            .ban_user(&user_id(&params.user_id)?, params.reason.as_deref())
            .await
            .context("banning")
    }

    pub(super) async fn unban(&self, params: MemberActionParams) -> Result<()> {
        self.room(&params.room_id)?
            .unban_user(&user_id(&params.user_id)?, params.reason.as_deref())
            .await
            .context("unbanning")
    }

    pub(super) async fn set_state(&self, params: SetStateParams) -> Result<EventIdResult> {
        let room = self.room(&params.room_id)?;
        // Encryption turned on here counts at once and for good: nothing goes
        // to the room in plaintext from this device again. The store keeps
        // the write with that before it goes; a write that fails without a
        // refusal from the homeserver may have been taken, and is finished by
        // itself (`finish_encryption_writes`). Only the event with the empty
        // state key is the room's encryption.
        let writing = if turns_encryption_on(Some(&params.event_type), Some(&params.state_key)) {
            Some(
                self.client
                    .begin_encryption_write(room.room_id(), params.content.clone())
                    .await
                    .context("recording the encryption write")?,
            )
        } else {
            None
        };
        let mut sending = room.send_state_event_raw(
            &params.event_type,
            &params.state_key,
            params.content.clone(),
        );
        if writing.is_some() {
            // Sent once, also across a token refresh: what became of it is
            // then known, and a write that may not have arrived is finished
            // by `finish_encryption_writes`, never repeated blindly.
            sending = sending.with_request_config(self.client.request_config().no_replay());
        }
        // However this ends, also cut off, a write that may not have arrived
        // is finished by `finish_encryption_writes`, which is woken for it.
        struct Wake<'a>(&'a tokio::sync::Notify, bool);
        impl Drop for Wake<'_> {
            fn drop(&mut self) {
                if self.1 {
                    self.0.notify_one();
                }
            }
        }
        let mut wake = Wake(&self.encryption_writes, writing.is_some());
        let response = match sending.await {
            Ok(response) => {
                if let Some(writing) = writing {
                    writing.succeeded().await;
                }
                wake.1 = false;
                response
            }
            Err(error) => {
                if let Some(writing) = writing {
                    writing.failed(&error).await;
                    wake.1 = !matrix_sdk::encryption_write_refused(&error);
                }
                return Err(error).context("sending the state event");
            }
        };
        self.state_written(
            &room,
            &params.event_type,
            &params.state_key,
            &params.content,
            &response.event_id,
        );
        Ok(EventIdResult {
            event_id: response.event_id.to_string(),
        })
    }

    /// The homeserver took a state event from here: open streams show it
    /// until the homeserver's state has it.
    pub(super) fn state_written(
        &self,
        room: &Room,
        event_type: &str,
        state_key: &str,
        content: &Value,
        event_id: &EventId,
    ) {
        let sent = serde_json::json!({
            "type": event_type,
            "state_key": state_key,
            "content": content,
            "sender": self.user_id,
            "event_id": event_id,
            "origin_server_ts": MilliSecondsSinceUnixEpoch::now(),
        });
        // What a stream opened from now on fetches already has it.
        self.state_cache
            .lock()
            .unwrap()
            .remove(&(room.room_id().to_owned(), event_type.to_owned()));
        let _ = self.state_sent.send((room.room_id().to_owned(), sent));
    }

    pub(super) async fn get_state(&self, params: GetStateParams) -> Result<Vec<Json>> {
        let room = self.room(&params.room_id)?;
        let event_type = StateEventType::from(params.event_type.as_str());
        let events = match &params.state_key {
            Some(state_key) => room
                .get_state_event(event_type, state_key)
                .await
                .context("reading room state")?
                .into_iter()
                .collect(),
            None => room
                .get_state_events(event_type)
                .await
                .context("reading room state")?,
        };
        let mut stored: Vec<Value> = events.iter().filter_map(state_json).collect();
        if params.event_type == "m.room.member" {
            let user = params.state_key.as_deref();
            stored = self.members_told.events(room.room_id(), stored, user);
        }
        let fetched = if params.complete == Some(true) {
            self.try_fetch_state_since(&room, &params.event_type, STATE_CACHE_MS, true)
                .await
                .map_err(|error| {
                    BackendError::internal(format!("asking the homeserver for room state: {error}"))
                })?
        } else {
            self.fetch_state(&room, &params.event_type).await
        };
        let wanted = |event: &Value| {
            params
                .state_key
                .as_deref()
                .is_none_or(|key| event.get("state_key").and_then(Value::as_str) == Some(key))
        };
        let fetched: Vec<Value> = fetched.into_iter().filter(wanted).collect();
        Ok(merge_state(stored, &fetched))
    }

    pub(super) async fn event_at(&self, params: EventAtParams) -> Result<EventIdResult> {
        /// How many events are asked for at once after the homeserver's
        /// event, when that one has no place of its own in the timeline.
        const PAGE: u32 = 50;
        /// How many such pages are looked through before giving up.
        const PAGES: usize = 4;
        let room = self.room(&params.room_id)?;
        let found = self.timestamp_to_event(&room, params.ts).await?;
        let rules = room.clone_info().room_version_rules_or_default();
        // The event as the homeserver has it now: a copy held here may not
        // know yet that it was deleted.
        let request = get_room_event::v3::Request::new(room.room_id().to_owned(), found.clone());
        // Written down as the SDK's own fetches are: a deletion the copy
        // fetched now is the first to tell is not lost if the app stops.
        let replay = room.redaction_replay(&request).await;
        let fetched = room
            .capture_redaction_targets(
                "event",
                replay,
                std::future::IntoFuture::into_future(self.client.send(request)),
                |response, rules, out| targets_of_json(response.event.json(), rules, out),
            )
            .await
            .map_err(IntoBackendError::into_backend_error)?;
        let raw = match fetched {
            Ok(response) => raw_value(&response.event),
            Err(_) => room
                .load_or_fetch_event(&found, None)
                .await
                .map_err(IntoBackendError::into_backend_error)
                .map(|event| raw_value(event.raw()))?,
        };
        if let Some(raw) = &raw {
            self.search_saw(room.room_id().as_str(), raw).await;
            // The room's encryption event, read here, counts as one sync
            // brought.
            if turns_encryption_on(
                raw.get("type").and_then(Value::as_str),
                Some(raw.get("state_key").and_then(Value::as_str).unwrap_or("-")),
            ) && let Err(error) = self.client.require_room_encryption(room.room_id()).await
            {
                tracing::warn!(room = %room.room_id(), %error, "could not store that the room must be encrypted");
            }
        }
        let rows = params.rows.clone().unwrap_or_default();
        if raw.is_some_and(|raw| row_shown(&raw, &rules, &rows)) {
            return Ok(EventIdResult {
                event_id: found.to_string(),
            });
        }
        // A reaction, an edit, a deletion, a reply in a thread, or an event
        // the timeline hides: the time is where the next event the timeline
        // shows is, in the room's order.
        let first_shown = |events: &[TimelineEvent]| -> Option<OwnedEventId> {
            events.iter().find_map(|event| {
                let raw = raw_value(event.raw())?;
                if row_shown(&raw, &rules, &rows) {
                    event.event_id().map(ToOwned::to_owned)
                } else {
                    None
                }
            })
        };
        let context =
            asked_again(|| room.event_with_context(&found, true, UInt::from(PAGE * 2), None))
                .await
                .map_err(IntoBackendError::into_backend_error)?;
        let seen: Vec<Value> = context
            .events_before
            .iter()
            .chain(&context.event)
            .chain(&context.events_after)
            .filter_map(|event| raw_value(event.raw()))
            .collect();
        self.search_saw_all(room.room_id().as_str(), &seen).await;
        if let Some(next) = first_shown(&context.events_after) {
            return Ok(EventIdResult {
                event_id: next.to_string(),
            });
        }
        let mut token = context.next_batch_token;
        for _ in 0..PAGES {
            let Some(from) = token.take() else {
                break;
            };
            let page = asked_again(|| {
                let mut options = MessagesOptions::forward().from(Some(from.as_str()));
                options.limit = UInt::from(PAGE);
                room.messages(options)
            })
            .await
            .map_err(IntoBackendError::into_backend_error)?;
            let seen: Vec<Value> = page
                .chunk
                .iter()
                .filter_map(|event| raw_value(event.raw()))
                .collect();
            self.search_saw_all(room.room_id().as_str(), &seen).await;
            if let Some(next) = first_shown(&page.chunk) {
                return Ok(EventIdResult {
                    event_id: next.to_string(),
                });
            }
            // No further token, or the same one again: the room ends here.
            // An empty page with one is not the end.
            token = page.end.filter(|end| *end != from);
            if token.is_none() {
                break;
            }
        }
        Err(match token {
            None => BackendError {
                code: ErrorCode::Matrix,
                message: "Nothing has been said in the room since then.".to_owned(),
                matrix: Some(MatrixErrorInfo {
                    errcode: "M_NOT_FOUND".to_owned(),
                    status: 404,
                    retry_after_ms: None,
                }),
            },
            Some(_) => BackendError::internal(
                "Only reactions, edits and deletions follow that time for a long while.",
            ),
        })
    }

    /// The first event of a room at or after a time, as the homeserver
    /// finds it: by the stable route, or by MSC3030's unstable one where the
    /// homeserver does not know the stable route.
    async fn timestamp_to_event(&self, room: &Room, ts: u64) -> Result<OwnedEventId> {
        let since = UInt::try_from(ts)
            .map_err(|_| BackendError::bad_request("the time is out of range"))?;
        let request = get_event_by_timestamp::v1::Request::since(
            room.room_id().to_owned(),
            MilliSecondsSinceUnixEpoch(since),
        );
        let error = match self.client.send(request).await {
            Ok(response) => return Ok(response.event_id),
            Err(error) => error.into_backend_error(),
        };
        let unknown = error
            .matrix
            .as_ref()
            .is_some_and(|m| route_unknown(m.status, Some(m.errcode.as_str())));
        if !unknown {
            // The homeserver's own words say why nothing was found.
            return Err(error);
        }
        let path = format!(
            "/_matrix/client/unstable/org.matrix.msc3030/rooms/{}/timestamp_to_event",
            room.room_id()
        );
        let query = [
            ("ts".to_owned(), ts.to_string()),
            ("dir".to_owned(), "f".to_owned()),
        ];
        let answer = self
            .send_raw(Method::GET, &path, Some(&query), None)
            .await?;
        answer["event_id"]
            .as_str()
            .and_then(|id| EventId::parse(id).ok())
            .ok_or_else(|| BackendError::internal("the homeserver named no event"))
    }

    pub(super) async fn get_states(&self, params: GetStatesParams) -> Result<Vec<RoomStates>> {
        let event_type = params.event_type;
        if SYNCED_STATE.contains(&event_type.as_str()) {
            return Err(BackendError::bad_request(
                "the sync carries this type: read it with room.getState",
            ));
        }
        let now = u64::from(MilliSecondsSinceUnixEpoch::now().0);
        let mut found = Vec::new();
        let mut asked = Vec::new();
        for room_id in params.room_ids {
            let id = OwnedRoomId::try_from(room_id.as_str())
                .map_err(|_| BackendError::bad_request(format!("not a room ID: {room_id}")))?;
            let cached = fresh_state(
                self.state_cache
                    .lock()
                    .unwrap()
                    .get(&(id.clone(), event_type.clone())),
                now,
                STATE_CACHE_MS,
                true,
            );
            match cached {
                Some(events) => found.push(RoomStates { room_id, events }),
                None => asked.push(id),
            }
        }
        for batch in asked.chunks(STATE_BATCH) {
            let moved: Vec<u64> = batch.iter().map(|id| self.states_moved(id)).collect();
            let subscriptions: serde_json::Map<String, Value> = batch
                .iter()
                .map(|id| {
                    (
                        id.to_string(),
                        serde_json::json!({ "required_state": [[event_type, "*"]], "timeline_limit": 0 }),
                    )
                })
                .collect();
            let response = self
                .raw_request(RawRequestParams {
                    method: "POST".to_owned(),
                    path: SLIDING_SYNC_PATH.to_owned(),
                    query: Some(vec![("timeout".to_owned(), "0".to_owned())]),
                    body: Some(serde_json::json!({
                        "conn_id": STATES_CONNECTION,
                        "lists": {},
                        "room_subscriptions": subscriptions,
                    })),
                })
                .await?;
            for (id, moved) in batch.iter().zip(moved) {
                let room_id = id.to_string();
                let Some(answered) = response.pointer(&format!(
                    "/rooms/{}",
                    room_id.replace('~', "~0").replace('/', "~1")
                )) else {
                    return Err(BackendError::internal(format!(
                        "the homeserver left {room_id} out of its answer"
                    )));
                };
                let events: Vec<Value> = answered
                    .get("required_state")
                    .and_then(Value::as_array)
                    .map(|events| {
                        events
                            .iter()
                            .filter(|event| event["type"] == event_type.as_str())
                            .cloned()
                            .collect()
                    })
                    .unwrap_or_default();
                let mut cache = self.state_cache.lock().unwrap();
                let at = match self.states_moved(id) == moved {
                    true => now,
                    false => 0,
                };
                insert_state(
                    &mut cache,
                    (id.clone(), event_type.clone()),
                    at,
                    events.clone(),
                    true,
                );
                drop(cache);
                found.push(RoomStates { room_id, events });
            }
        }
        Ok(found)
    }

    pub(super) async fn via(&self, params: RoomParams) -> Result<Vec<String>> {
        let servers = self
            .room(&params.room_id)?
            .route()
            .await
            .context("choosing servers for a link")?;
        Ok(servers
            .into_iter()
            .map(|server| server.to_string())
            .collect())
    }

    pub(super) async fn user_rooms(&self, params: UserParams) -> Result<UserRooms> {
        let user_id = user_id(&params.user_id)?;
        let mut rooms = self.stored_user_rooms(&user_id).await;
        // The stored member lists are incomplete for rooms that were never
        // opened. A homeserver that can tell fills the rest in.
        match self.server_mutual_rooms(&user_id).await {
            MutualRooms::Answered(room_ids) => self.add_server_rooms(&mut rooms.met, &room_ids),
            MutualRooms::NotOffered => {}
            // What the device holds is all there is. Rooms it knows of
            // answer; knowing of none is no answer, the homeserver's would
            // have been.
            MutualRooms::Failed(error) => {
                if rooms.met.shared.is_empty() && rooms.met.banned_in.is_empty() {
                    return Err(error);
                }
            }
        }
        Ok(rooms.met)
    }

    /// Where the account has met a user by what the device knows: the
    /// joined rooms where the user's known membership is a join or a ban.
    /// Never fetches a member list.
    async fn stored_user_rooms(&self, user_id: &UserId) -> KnownRooms {
        let mut rooms = UserRooms {
            shared: Vec::new(),
            banned_in: Vec::new(),
        };
        let mut out = HashMap::new();
        for room in self.client.joined_rooms() {
            let Some(member) = self.member_now(&room, user_id).await else {
                continue;
            };
            let room_id = room.room_id().to_string();
            if member.membership == MembershipState::Join {
                rooms.shared.push(room_id);
                continue;
            }
            if member.membership == MembershipState::Ban {
                rooms.banned_in.push(room_id.clone());
            }
            out.insert(room_id, member.event_id);
        }
        KnownRooms { met: rooms, out }
    }

    /// Adds the rooms a homeserver named that the account is joined to.
    fn add_server_rooms(&self, rooms: &mut UserRooms, room_ids: &[String]) {
        for room_id in room_ids {
            let joined = RoomId::parse(room_id)
                .ok()
                .and_then(|id| self.client.get_room(&id))
                .is_some_and(|room| room.state() == RoomState::Joined);
            if joined && !rooms.shared.contains(room_id) {
                rooms.shared.push(room_id.clone());
            }
        }
    }

    /// `user.rooms`, again whenever what it rests on changes: a sync that
    /// brings a membership of the user's or of the account's, a room the
    /// account left, or a room's stored members changing by another way (a
    /// member list loaded, which is how a homeserver that sends members
    /// lazily may first tell of the user). The homeserver's lookup is asked once and its answer
    /// kept while the stream runs, but for the rooms where the device learns
    /// better since; one that failed is asked again after a while (10 s,
    /// doubling up to 5 min), whatever changes before that, and meanwhile the
    /// stream says what the device stores. Nothing is fetched on a change.
    pub(super) async fn user_rooms_stream(
        &self,
        params: UserParams,
        emitter: &Emitter,
    ) -> Result<()> {
        const FIRST_RETRY: Duration = Duration::from_secs(10);
        const LAST_RETRY: Duration = Duration::from_secs(300);
        let user_id = user_id(&params.user_id)?;
        let own = self.client.user_id().map(ToOwned::to_owned);
        let mut updates = self.client.subscribe_to_all_room_updates_shared();
        let mut told = self.members_told.subscribe();
        // The account's own joins and leaves, also those a sync does not
        // bring (a leave found by reconciling the room list).
        let mut memberships = self.client.room_info_notable_update_receiver();
        // The homeserver's answer, once it gave one, or nothing to add when
        // it offers no lookup.
        let mut server: Option<Vec<String>> = None;
        // The rooms the user was not in by what the device knew before.
        let mut out_before = HashMap::new();
        let mut retry = FIRST_RETRY;
        let mut due = Instant::now();
        let mut last: Option<(Vec<String>, Vec<String>, bool)> = None;
        loop {
            if server.is_none() && due <= Instant::now() {
                out_before = self.stored_user_rooms(&user_id).await.out;
                match self.server_mutual_rooms(&user_id).await {
                    MutualRooms::Answered(room_ids) => server = Some(room_ids),
                    MutualRooms::NotOffered => server = Some(Vec::new()),
                    MutualRooms::Failed(_) => {
                        due = Instant::now() + retry;
                        retry = (retry * 2).min(LAST_RETRY);
                    }
                }
            }
            // Taken before the store is read, so that no change falls between.
            let mut member_updates: Vec<_> = self
                .client
                .joined_rooms()
                .iter()
                .map(|room| room.room_member_updates_sender.subscribe())
                .collect();
            let KnownRooms {
                met: mut rooms,
                out,
            } = self.stored_user_rooms(&user_id).await;
            if let Some(room_ids) = &mut server {
                // Once the device sees them come or leave, it knows better.
                room_ids.retain(|room_id| {
                    !rooms.shared.contains(room_id)
                        && out
                            .get(room_id)
                            .is_none_or(|left| out_before.get(room_id) == Some(left))
                });
                self.add_server_rooms(&mut rooms, room_ids);
            }
            // Without the homeserver's answer, what the device stores is
            // only part of it: the UI keeps what it shows until it came.
            let complete = server.is_some();
            let now = (rooms.shared.clone(), rooms.banned_in.clone(), complete);
            if last.as_ref() != Some(&now) {
                if complete {
                    emitter.snap(&rooms);
                } else {
                    emitter.snap_partial(&rooms);
                }
                last = Some(now);
            }
            let changed = async {
                loop {
                    tokio::select! {
                        update = updates.recv() => match update {
                            Ok(update) => {
                                if touches_membership(&update, &user_id, own.as_deref()) {
                                    return true;
                                }
                            }
                            Err(RecvError::Lagged(_)) => return true,
                            Err(RecvError::Closed) => return false,
                        },
                        notable = memberships.recv() => match notable {
                            Ok(notable) => {
                                if notable.reasons.contains(
                                    matrix_sdk_base::RoomInfoNotableUpdateReasons::MEMBERSHIP,
                                ) {
                                    return true;
                                }
                            }
                            Err(RecvError::Lagged(_)) => return true,
                            Err(RecvError::Closed) => return false,
                        },
                        told = told.recv() => match told {
                            Ok(changed) => {
                                let theirs = |user: &OwnedUserId| {
                                    *user == user_id || own.as_ref() == Some(user)
                                };
                                if changed.users.iter().any(theirs) {
                                    return true;
                                }
                            }
                            Err(RecvError::Lagged(_)) => return true,
                            Err(RecvError::Closed) => return false,
                        },
                        touched = members_touched(&mut member_updates, &user_id, own.as_deref()) => {
                            if touched {
                                return true;
                            }
                        }
                    }
                }
            };
            if server.is_none() {
                let wait = due.saturating_duration_since(Instant::now());
                tokio::select! {
                    open = changed => if !open { return Ok(()) },
                    () = matrix_sdk::sleep::sleep(wait) => {}
                }
            } else if !changed.await {
                return Ok(());
            }
        }
    }

    /// The rooms the homeserver knows the account to share with a user, from
    /// a homeserver that offers the lookup (MSC2666): the stable route where
    /// it advertises it, else the earlier unstable one.
    async fn server_mutual_rooms(&self, user_id: &UserId) -> MutualRooms {
        const STABLE: &str = "uk.half-shot.msc2666.query_mutual_rooms.stable";
        const UNSTABLE: &str = "uk.half-shot.msc2666.query_mutual_rooms";

        let features = match self
            .client
            .unstable_features()
            .await
            .context("asking what the homeserver offers")
        {
            Ok(features) => features,
            Err(error) => return MutualRooms::Failed(error),
        };
        let offers = |name: &str| features.iter().any(|feature| feature.as_str() == name);
        let mut routes = Vec::new();
        if offers(STABLE) {
            routes.push(MutualRoute::STABLE);
        }
        if offers(UNSTABLE) {
            routes.push(MutualRoute::UNSTABLE);
        }
        let mut failed = None;
        for route in routes {
            match self.mutual_rooms_on(route, user_id).await {
                Ok(rooms) => return MutualRooms::Answered(rooms),
                Err(error) => failed = Some(error),
            }
        }
        match failed {
            Some(error) => MutualRooms::Failed(error),
            None => MutualRooms::NotOffered,
        }
    }

    /// Every page of one route's answer.
    async fn mutual_rooms_on(&self, route: MutualRoute, user_id: &UserId) -> Result<Vec<String>> {
        // More pages than any account needs; a homeserver that never stops
        // handing out tokens is not followed forever.
        const MAX_PAGES: usize = 20;

        let mut rooms = Vec::new();
        let mut from: Option<String> = None;
        for _ in 0..MAX_PAGES {
            let mut query = vec![("user_id".to_owned(), user_id.to_string())];
            if let Some(token) = from.take() {
                query.push((route.from.to_owned(), token));
            }
            let page = self
                .raw_request(RawRequestParams {
                    method: "GET".to_owned(),
                    path: route.path.to_owned(),
                    query: Some(query),
                    body: None,
                })
                .await?;
            let joined = page
                .get("joined")
                .and_then(Value::as_array)
                .ok_or_else(|| BackendError::internal("the shared rooms answer has no rooms"))?;
            rooms.extend(
                joined
                    .iter()
                    .filter_map(|room_id| room_id.as_str().map(str::to_owned)),
            );
            match page.get(route.next).and_then(Value::as_str) {
                Some(token) => from = Some(token.to_owned()),
                None => break,
            }
        }
        Ok(rooms)
    }

    pub(super) async fn ignore(&self, params: UsersParams, ignore: bool) -> Result<()> {
        let account = self.client.account();
        for id in &params.user_ids {
            let user_id = user_id(id)?;
            if ignore {
                account.ignore_user(&user_id).await
            } else {
                account.unignore_user(&user_id).await
            }
            .context("changing the ignored users")?;
        }
        Ok(())
    }

    /// Notes that the room is opening, until the returned mark is dropped:
    /// its member list is being fetched for the first time in this view.
    pub(super) fn note_opening(&self, room_id: &RoomId) -> Opening<'_> {
        let (opened, watch) = tokio::sync::watch::channel(false);
        self.opening
            .lock()
            .unwrap()
            .insert(room_id.to_owned(), watch.clone());
        Opening {
            rooms: &self.opening,
            room_id: room_id.to_owned(),
            opened,
            watch,
        }
    }

    /// Waits until the room is not opening, see `Active::note_opening`, for
    /// `OPENING_PATIENCE` at most.
    async fn after_opening(&self, room_id: &RoomId) {
        let watch = self.opening.lock().unwrap().get(room_id).cloned();
        if let Some(mut watch) = watch {
            let _ =
                matrix_sdk::timeout::timeout(watch.wait_for(|opened| *opened), OPENING_PATIENCE)
                    .await;
        }
    }

    /// Learns, in the background, the devices of the members of an
    /// encrypted room whose members were just loaded, as v1.9.3 did: a
    /// message written there, or the preparation for it, then does not wait
    /// for that. Shares no key.
    fn learn_member_devices(&self, room: &Room) {
        if !room.encryption_state().is_encrypted() {
            return;
        }
        let room = room.clone();
        let gate = self.preparations.clone();
        self.tasks.spawn_tracked(async move {
            // Under the preparations' gate, see `Active::close_preparations`.
            let gate = gate.read_owned().await;
            if !*gate {
                return;
            }
            if let Err(error) = room.query_member_devices().await {
                tracing::debug!(room = %room.room_id(), %error, "could not learn the members' devices");
            }
        });
    }

    /// "Drop Typing Status": the room and the room list stop showing who is
    /// typing there until the homeserver names them anew.
    pub(super) fn drop_typing(&self, params: RoomParams) -> Result<()> {
        let room = self.room(&params.room_id)?;
        self.typing_now.drop_shown(room.room_id().as_str());
        Ok(())
    }

    pub(super) async fn set_typing(&self, params: TypingParams) -> Result<()> {
        let room = self.room(&params.room_id)?;
        if params.typing {
            self.note_foreground();
            self.note_writing_in(room.room_id());
            self.elsewhere.typing_here(room.room_id());
        }
        self.own_typing.set(&room, params.typing, &self.tasks).await
    }

    /// Gets an encrypted room ready for the message the user is writing
    /// (`room.prepareToEncrypt`), as v1.9.3 did when its composer got the
    /// focus. Before the first sync of this session the room's members and
    /// devices are those an earlier session left, so nothing is done then;
    /// nor while a preparation of the room runs.
    pub(super) async fn prepare_to_encrypt(self: &Arc<Self>, params: RoomParams) -> Result<bool> {
        let room = self.room(&params.room_id)?;
        self.note_foreground();
        // Not while the room opens: its member list is being loaded and
        // their devices learned, which the preparation would wait for or
        // slow; once they are, it finds them done.
        self.after_opening(room.room_id()).await;
        if !matches!(
            self.room_list.loading_state().get(),
            RoomListLoadingState::Loaded { .. }
        ) {
            return Ok(false);
        }
        // Only with a window shown and the app in front; the request itself
        // comes from the room's view, its composer.
        if !self.keeps_ready() {
            return Ok(false);
        }
        let Some(_gate) = self.preparation_gate().await else {
            return Ok(false);
        };
        let Some(_turn) = Preparing::start(&self.preparing, room.room_id()) else {
            return Ok(false);
        };
        // Whether the SDK did prepare: not for a room it does not know as
        // joined and encrypted, which the composer then asks about again.
        let prepared = Box::pin(room.prepare_to_encrypt())
            .await
            .context("getting the room ready to encrypt")?;
        if prepared {
            self.keep_ready(&room);
        }
        Ok(prepared)
    }

    /// Whether rooms may be kept ready for a message now: a window shows the
    /// account and the app is not in the background. A room itself is kept
    /// ready only while the user writes in it, see `Active::keep_ready`.
    pub(super) fn keeps_ready(&self) -> bool {
        !*self.background_now.borrow() && self.shown_in_a_window()
    }

    /// Notes that the user writes in the room: a room kept ready stays so for
    /// `KEEP_READY_IDLE` more, see `Active::keep_ready`.
    pub(super) fn note_writing_in(&self, room_id: &RoomId) {
        if let Some(until) = self.keeping_ready.lock().unwrap().get_mut(room_id) {
            *until = (*until).max(now_ms() + KEEP_READY_IDLE.as_millis() as u64);
        }
    }

    /// The guard a preparation runs under, or nothing once the account is
    /// being signed out (see `Active::close_preparations`).
    pub(super) async fn preparation_gate(&self) -> Option<tokio::sync::OwnedRwLockReadGuard<bool>> {
        let gate = self.preparations.clone().read_owned().await;
        (*gate).then_some(gate)
    }

    /// Stops preparations for the sign-out: waits for those running (for a
    /// while at most) and lets none start after.
    pub(super) async fn close_preparations(&self) {
        match matrix_sdk::timeout::timeout(self.preparations.write(), CLOSE_PATIENCE).await {
            Ok(mut open) => *open = false,
            Err(_) => {
                tracing::warn!("preparations still running at sign-out, going on without them")
            }
        }
    }

    /// Keeps the room ready for the message for `KEEP_READY_IDLE` after its
    /// last preparation or the user's last typing in it (leaving the room's
    /// view, or hiding it, ends that), with a window shown and the app in
    /// front (see `Active::keeps_ready`): whatever leaves its member list to be loaded
    /// again (a sync gap, which a room list answer with one event per room
    /// says for every room) has the preparation run again in the
    /// background. That loads the list again and, as the list cannot show
    /// who came and went in a gap, gives the room a new key, which goes out
    /// before the message rather than with it.
    fn keep_ready(self: &Arc<Self>, room: &Room) {
        let until = now_ms() + KEEP_READY_IDLE.as_millis() as u64;
        let first = self
            .keeping_ready
            .lock()
            .unwrap()
            .insert(room.room_id().to_owned(), until)
            .is_none();
        if !first {
            return;
        }
        let active = self.clone();
        let room = room.clone();
        // The room's info is watched, not its sync updates: the flag that
        // says the member list is complete can also go back with a room info
        // saved from an older copy. Subscribed to before the task runs, and
        // the member list looked at once first, so that nothing in between
        // is missed.
        let mut info = room.subscribe_info();
        self.tasks.spawn_tracked(async move {
            let keeping = active.keeping_ready.clone();
            let mut first = true;
            loop {
                if !first {
                    // Ended only if no preparation moved the end on meanwhile.
                    let left = {
                        let mut keeping = keeping.lock().unwrap();
                        let until = keeping.get(room.room_id()).copied().unwrap_or(0);
                        let left = until.saturating_sub(now_ms());
                        if left == 0 {
                            keeping.remove(room.room_id());
                        }
                        left
                    };
                    if left == 0 {
                        return;
                    }
                    match matrix_sdk::timeout::timeout(info.next(), Duration::from_millis(left))
                        .await
                    {
                        Ok(None) => break,
                        Err(_) => continue,
                        Ok(Some(_)) => {}
                    }
                }
                first = false;
                if room.are_members_synced() {
                    continue;
                }
                // Not with no window shown or the app in the background,
                // nor once the account is being signed out.
                if !active.keeps_ready() {
                    break;
                }
                let Some(gate) = active.preparation_gate().await else { break };
                let started = Instant::now();
                let prepared = Box::pin(room.prepare_to_encrypt()).await;
                drop(gate);
                // The list may fall behind again at once, or not come at all:
                // the homeserver rests for as long as it worked on this one.
                let ran = Instant::now().saturating_duration_since(started);
                let mut rest = crate::error::still_at_work(ran);
                if let Err(error) = prepared {
                    tracing::debug!(room = %room.room_id(), %error, "could not keep the room ready to encrypt");
                    rest = rest.max(KEEP_READY_RETRY);
                }
                sleep(rest).await;
            }
            keeping.lock().unwrap().remove(room.room_id());
        });
    }
}

/// How long after its last preparation, or the user's last typing in it, a
/// room is still kept ready, see `Active::keep_ready`.
const KEEP_READY_IDLE: Duration = Duration::from_secs(30);

/// How long at least after a preparation that failed a room is got ready
/// again by itself. The message itself does not wait for that.
const KEEP_READY_RETRY: Duration = Duration::from_secs(5);

/// How long a sign-out waits for the preparations running, see
/// `Active::close_preparations`.
const CLOSE_PATIENCE: Duration = Duration::from_secs(15);

use crate::util::now_ms;

/// How long a room counts as opening at most, see `Active::note_opening`.
const OPENING_PATIENCE: Duration = Duration::from_secs(5);

/// A room opening, see `Active::note_opening`: when dropped, whatever waits
/// for the room's opening goes on.
pub(super) struct Opening<'a> {
    rooms: &'a std::sync::Mutex<HashMap<OwnedRoomId, tokio::sync::watch::Receiver<bool>>>,
    room_id: OwnedRoomId,
    opened: tokio::sync::watch::Sender<bool>,
    watch: tokio::sync::watch::Receiver<bool>,
}

impl Drop for Opening<'_> {
    fn drop(&mut self) {
        let _ = self.opened.send(true);
        let mut rooms = self.rooms.lock().unwrap();
        if rooms
            .get(&self.room_id)
            .is_some_and(|watch| watch.same_channel(&self.watch))
        {
            rooms.remove(&self.room_id);
        }
    }
}

/// A room's place among those being got ready for an encrypted message,
/// given up when the preparation ends or is dropped.
struct Preparing<'a> {
    rooms: &'a std::sync::Mutex<std::collections::HashSet<OwnedRoomId>>,
    room_id: OwnedRoomId,
}

impl<'a> Preparing<'a> {
    /// The room's place, unless a preparation of it runs already.
    fn start(
        rooms: &'a std::sync::Mutex<std::collections::HashSet<OwnedRoomId>>,
        room_id: &RoomId,
    ) -> Option<Self> {
        rooms
            .lock()
            .unwrap()
            .insert(room_id.to_owned())
            .then(|| Self {
                rooms,
                room_id: room_id.to_owned(),
            })
    }
}

impl Drop for Preparing<'_> {
    fn drop(&mut self) {
        self.rooms.lock().unwrap().remove(&self.room_id);
    }
}

/// Puts what a stream knows of a room's state into its cache entry. A
/// stream may have started from an answer that left the room out, so the
/// entry no longer counts as complete.
///
/// A complete entry stays as it is: it is kept up to date by itself
/// ([`follow_states`]).
fn remember(entry: &mut (u64, Vec<Value>, bool), events: &[Value]) {
    if !entry.2 {
        entry.1 = events.to_vec();
    }
}

/// Takes what a sync brought for a room into the states kept of it; what it
/// left out may have been a change of them, and they count as old then.
/// Returns whether anything of that may matter to an answer under way.
fn follow_states(
    cache: &mut super::StateCache,
    room_id: &RoomId,
    updates: &matrix_sdk::sync::JoinedRoomUpdate,
) -> bool {
    let state = match &updates.state {
        matrix_sdk::sync::State::Before(events) | matrix_sdk::sync::State::After(events) => events,
    };
    let changes: Vec<Value> = state
        .iter()
        .filter_map(raw_value)
        .chain(
            updates
                .timeline
                .events
                .iter()
                .filter_map(|event| raw_value(event.raw())),
        )
        .filter(|event| state_key_of(event).is_some() || event["type"] == "m.room.redaction")
        .collect();
    let limited = updates.timeline.limited;
    if changes.is_empty() && !limited {
        return false;
    }
    for ((_, event_type), entry) in cache.iter_mut().filter(|((id, _), _)| id == room_id) {
        for event in &changes {
            if event["type"] == event_type.as_str() {
                upsert_state(&mut entry.1, event.clone());
            } else if event["type"] == "m.room.redaction" {
                redact_state(&mut entry.1, event);
            }
        }
        if limited {
            entry.0 = 0;
        }
    }
    true
}

/// Keeps the states asked of the homeserver up to date with the syncs, for
/// as long as the account is active.
pub(crate) async fn states_task(active: std::sync::Arc<Active>) {
    let mut updates = active.client.subscribe_to_all_room_updates_shared();
    loop {
        match updates.recv().await {
            Ok(updates) => {
                let mut cache = active.state_cache.lock().unwrap();
                let mut moved = active.states_moved.lock().unwrap();
                for (room_id, update) in &updates.joined {
                    if follow_states(&mut cache, room_id, update) {
                        *moved.entry(room_id.clone()).or_default() += 1;
                    }
                }
                for room_id in updates.left.keys() {
                    cache.retain(|(id, _), _| id != room_id);
                    *moved.entry(room_id.clone()).or_default() += 1;
                }
            }
            // Any of them may have changed.
            Err(RecvError::Lagged(_)) => {
                let mut cache = active.state_cache.lock().unwrap();
                cache.values_mut().for_each(|entry| entry.0 = 0);
                let mut moved = active.states_moved.lock().unwrap();
                moved.values_mut().for_each(|count| *count += 1);
            }
            Err(RecvError::Closed) => return,
        }
    }
}

/// What the cache holds of a room's state, if it was fetched less than
/// `max_age_ms` ago. An answer that left the room out does not count when the
/// state must be complete.
fn fresh_state(
    entry: Option<&(u64, Vec<Value>, bool)>,
    now: u64,
    max_age_ms: u64,
    strict: bool,
) -> Option<Vec<Value>> {
    let (at, events, answered) = entry?;
    (now.saturating_sub(*at) < max_age_ms && (*answered || !strict)).then(|| events.clone())
}

/// The lock that keeps a forget and a join of one room by one account
/// apart.
fn membership_lock(
    user_id: &matrix_sdk::ruma::UserId,
    room_id: &RoomId,
) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    use std::{
        collections::HashMap,
        sync::{Arc, LazyLock, Mutex, Weak},
    };
    type Key = (matrix_sdk::ruma::OwnedUserId, matrix_sdk::ruma::OwnedRoomId);
    static LOCKS: LazyLock<Mutex<HashMap<Key, Weak<tokio::sync::Mutex<()>>>>> =
        LazyLock::new(Default::default);
    let mut locks = LOCKS.lock().unwrap();
    locks.retain(|_, lock| lock.strong_count() > 0);
    let key = (user_id.to_owned(), room_id.to_owned());
    if let Some(lock) = locks.get(&key).and_then(Weak::upgrade) {
        return lock;
    }
    let lock = Arc::new(tokio::sync::Mutex::new(()));
    locks.insert(key, Arc::downgrade(&lock));
    lock
}

/// What became of the keys of a room's history, as the page is told.
fn history_share(shared: matrix_sdk::Result<usize>) -> HistoryShare {
    match shared {
        Ok(devices) => HistoryShare::Sent {
            devices: crate::util::clamp_u32(devices),
        },
        Err(matrix_sdk::Error::HistoryNotShared(HistoryNotShared::NoKeys)) => HistoryShare::NoKeys,
        Err(matrix_sdk::Error::HistorySentInPart { devices, error }) => HistoryShare::SentInPart {
            devices: crate::util::clamp_u32(devices),
            error: crate::error::sdk_message(&error),
        },
        Err(error) => HistoryShare::Failed {
            error: crate::error::sdk_message(&error),
        },
    }
}

/// Every account data event the device's store holds, of the account or of
/// one room, as the running sync stored it, sorted by type. Reads the store
/// alone: asking the homeserver with a sync of its own could take the
/// device's to-device messages away from its running sync.
pub(super) async fn stored_account_data(
    client: &Client,
    room_id: Option<&RoomId>,
) -> Result<Vec<AccountDataEntry>> {
    let store = client.state_store();
    let events: Vec<Value> = match room_id {
        None => store
            .get_account_data_events()
            .await
            .context("reading account data")?
            .iter()
            .filter_map(raw_value)
            .collect(),
        Some(room_id) => store
            .get_room_account_data_events(room_id)
            .await
            .context("reading room account data")?
            .iter()
            .filter_map(raw_value)
            .collect(),
    };
    let mut entries = events
        .into_iter()
        .filter_map(|mut event| {
            Some(AccountDataEntry {
                event_type: event.get("type")?.as_str()?.to_owned(),
                content: event.get_mut("content").map(Value::take)?,
            })
        })
        .collect::<Vec<_>>();
    entries.sort_by(|a, b| a.event_type.cmp(&b.event_type));
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::RoomVersionId;
    use serde_json::{Value, json};

    use super::{
        Echoes, RowRule, members_touched, redact_state, route_unknown, row_shown,
        shown_in_timeline, turns_encryption_on,
    };

    /// A date is found past an answer of the homeserver that failed in
    /// passing, for what is around the event it names and for each page after.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_date_is_found_past_a_passing_error() {
        use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

        use dirac_protocol::rooms::EventAtParams;
        use matrix_sdk::ruma::room_id;

        use crate::account::{auth::tests::signed_in, fake::Received};

        const HALL: &str = "!hall:example.org";
        let event = |id: &str, kind: &str, content: Value| {
            json!({
                "type": kind,
                "event_id": id,
                "room_id": HALL,
                "sender": "@someone:example.org",
                "origin_server_ts": 1_000,
                "content": content,
            })
        };
        let reaction = event(
            "$reaction",
            "m.reaction",
            json!({ "m.relates_to": {
                "rel_type": "m.annotation", "event_id": "$old", "key": "+",
            } }),
        );
        let message = event(
            "$message",
            "m.room.message",
            json!({ "msgtype": "m.text", "body": "hello" }),
        );
        let failed = [AtomicBool::new(false), AtomicBool::new(false)];
        let once = move |at: usize, answer: Value| {
            if failed[at].swap(true, SeqCst) {
                (200, answer)
            } else {
                (500, json!({ "errcode": "M_UNKNOWN", "error": "no" }))
            }
        };
        let (account, active, dir, _) = signed_in(move |received: &Received| {
            let path = &received.path;
            Some(if received.method == "POST" && path.contains("/join") {
                (200, json!({ "room_id": HALL }))
            } else if path.contains("/timestamp_to_event") {
                (
                    200,
                    json!({ "event_id": "$reaction", "origin_server_ts": 1_000 }),
                )
            } else if path.contains("/event/") {
                (200, reaction.clone())
            } else if path.contains("/context/") {
                let around = json!({
                    "event": reaction, "events_before": [], "events_after": [],
                    "state": [], "start": "back", "end": "on",
                });
                once(0, around)
            } else if path.ends_with("/messages") && received.target.contains("from=on") {
                once(1, json!({ "chunk": [message], "start": "on" }))
            } else {
                return None;
            })
        })
        .await;
        active
            .client
            .join_room_by_id(room_id!("!hall:example.org"))
            .await
            .unwrap();
        let found = active
            .event_at(EventAtParams {
                room_id: HALL.to_owned(),
                ts: 900,
                rows: None,
            })
            .await
            .expect("found past the errors");
        assert_eq!(found.event_id, "$message");
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `user.rooms` follows a room's stored members also where no sync names
    /// them (a member list loaded): a reload, or an update naming the user or
    /// the account, wakes it; one naming only others does not.
    #[tokio::test]
    async fn stored_members_of_the_user_wake_the_shared_rooms() {
        use std::{collections::BTreeSet, time::Duration};

        use matrix_sdk::ruma::{owned_user_id, user_id};
        use matrix_sdk_base::RoomMembersUpdate;
        use tokio::sync::broadcast;

        let (user, own) = (user_id!("@friend:x.y"), user_id!("@me:x.y"));
        let (first, _) = broadcast::channel(10);
        let (second, _) = broadcast::channel::<RoomMembersUpdate>(10);
        let soon = Duration::from_millis(200);

        let mut receivers = vec![first.subscribe(), second.subscribe()];
        second
            .send(RoomMembersUpdate::Partial {
                user_ids: BTreeSet::from([owned_user_id!("@other:x.y")]),
                power_levels_changed: false,
            })
            .unwrap();
        assert!(
            tokio::time::timeout(soon, members_touched(&mut receivers, user, Some(own)))
                .await
                .is_err(),
            "someone else's member woke it"
        );
        second
            .send(RoomMembersUpdate::Partial {
                user_ids: BTreeSet::from([user.to_owned()]),
                power_levels_changed: false,
            })
            .unwrap();
        assert!(members_touched(&mut receivers, user, Some(own)).await);
        first.send(RoomMembersUpdate::FullReload).unwrap();
        assert!(members_touched(&mut receivers, user, Some(own)).await);
        second
            .send(RoomMembersUpdate::Partial {
                user_ids: BTreeSet::from([own.to_owned()]),
                power_levels_changed: false,
            })
            .unwrap();
        assert!(members_touched(&mut receivers, user, Some(own)).await);

        // A room gone is left out; with none left it waits.
        drop((first, second));
        assert!(
            tokio::time::timeout(soon, members_touched(&mut receivers, user, Some(own)))
                .await
                .is_err()
        );
        assert!(receivers.is_empty());
    }

    /// Developer Tools lists account data from what the running sync stored:
    /// the global and each room's, apart, and no request of its own, least of
    /// all a sync (which on some homeservers takes the device's to-device
    /// messages away from its running sync).
    #[tokio::test]
    async fn account_data_is_listed_from_the_store_without_a_request() {
        use matrix_sdk::{
            config::SyncSettings, ruma::room_id, test_utils::mocks::MatrixMockServer,
        };

        use super::stored_account_data;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room = room_id!("!devtools:example.org");
        let space = room_id!("!devtools:example.org.space");
        let entry =
            |event_type: &str, content: Value| json!({ "type": event_type, "content": content });
        server
            .mock_sync()
            .ok_json(json!({
                "next_batch": "s1",
                "account_data": { "events": [
                    entry("org.example.second", json!({ "n": 2 })),
                    entry("org.example.first", json!({ "n": 1 })),
                ] },
                "rooms": { "join": {
                    room.as_str(): {
                        "account_data": { "events": [entry("org.example.room", json!({ "n": 3 }))] },
                    },
                    space.as_str(): {
                        "account_data": { "events": [entry("org.example.space", json!({ "n": 4 }))] },
                    },
                } },
            }))
            .mock_once()
            .mount()
            .await;
        client.sync_once(SyncSettings::default()).await.unwrap();
        let requests = server.server().received_requests().await.unwrap().len();

        let listed = |entries: Vec<dirac_protocol::rooms::AccountDataEntry>| {
            entries
                .into_iter()
                .map(|entry| (entry.event_type, entry.content))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            listed(stored_account_data(&client, None).await.unwrap()),
            vec![
                ("org.example.first".to_owned(), json!({ "n": 1 })),
                ("org.example.second".to_owned(), json!({ "n": 2 })),
            ]
        );
        assert_eq!(
            listed(stored_account_data(&client, Some(room)).await.unwrap()),
            vec![("org.example.room".to_owned(), json!({ "n": 3 }))]
        );
        assert_eq!(
            listed(stored_account_data(&client, Some(space)).await.unwrap()),
            vec![("org.example.space".to_owned(), json!({ "n": 4 }))]
        );
        assert_eq!(
            server.server().received_requests().await.unwrap().len(),
            requests,
            "listing asked the homeserver nothing"
        );
    }

    #[test]
    fn only_the_encryption_event_with_the_empty_state_key_turns_encryption_on() {
        assert!(turns_encryption_on(Some("m.room.encryption"), Some("")));
        assert!(turns_encryption_on(Some("m.room.encryption"), None));
        // Another state key is not the room's encryption: recording it as
        // expected would hold every message of an unencrypted room.
        assert!(!turns_encryption_on(
            Some("m.room.encryption"),
            Some("other")
        ));
        assert!(!turns_encryption_on(Some("m.room.name"), Some("")));
        assert!(!turns_encryption_on(None, Some("")));
    }

    #[test]
    fn only_what_has_a_place_of_its_own_is_shown() {
        let rules = RoomVersionId::V11.rules().unwrap();
        let event = |kind: &str, content: Value| {
            json!({
                "type": kind,
                "event_id": "$x",
                "sender": "@alex:example.org",
                "origin_server_ts": 1,
                "content": content,
            })
        };
        let message = event(
            "m.room.message",
            json!({ "msgtype": "m.text", "body": "x" }),
        );
        assert!(shown_in_timeline(&message, &rules));
        let reply = event(
            "m.room.message",
            json!({ "msgtype": "m.text", "body": "x", "m.relates_to": { "m.in_reply_to": { "event_id": "$e" } } }),
        );
        assert!(shown_in_timeline(&reply, &rules));
        let reaction = event(
            "m.reaction",
            json!({ "m.relates_to": { "rel_type": "m.annotation", "event_id": "$a", "key": "👍" } }),
        );
        assert!(!shown_in_timeline(&reaction, &rules));
        let edit = event(
            "m.room.message",
            json!({ "msgtype": "m.text", "body": "* x", "m.new_content": { "msgtype": "m.text", "body": "x" }, "m.relates_to": { "rel_type": "m.replace", "event_id": "$b" } }),
        );
        assert!(!shown_in_timeline(&edit, &rules));
        let in_thread = event(
            "m.room.message",
            json!({ "msgtype": "m.text", "body": "x", "m.relates_to": { "rel_type": "m.thread", "event_id": "$c" } }),
        );
        assert!(!shown_in_timeline(&in_thread, &rules));
        let deletion = event("m.room.redaction", json!({ "redacts": "$d" }));
        assert!(!shown_in_timeline(&deletion, &rules));
        let mut joined = event("m.room.member", json!({ "membership": "join" }));
        joined["state_key"] = json!("@alex:example.org");
        assert!(shown_in_timeline(&joined, &rules));
    }

    #[test]
    fn a_time_lands_only_on_what_the_timeline_gives_a_row() {
        let rules = RoomVersionId::V11.rules().unwrap();
        let shown = RowRule::default();
        let all = RowRule {
            show_hidden: true,
            ..RowRule::default()
        };
        let event = |kind: &str, state_key: Option<&str>, content: Value| {
            let mut event = json!({
                "type": kind,
                "event_id": "$x",
                "sender": "@alex:example.org",
                "origin_server_ts": 1,
                "content": content,
            });
            if let Some(key) = state_key {
                event["state_key"] = json!(key);
            }
            event
        };
        let message = event(
            "m.room.message",
            None,
            json!({ "msgtype": "m.text", "body": "x" }),
        );
        assert!(row_shown(&message, &rules, &shown));
        // A deleted message: a row only with hidden events shown.
        let mut deleted = event("m.room.message", None, json!({}));
        deleted["unsigned"] = json!({ "redacted_because": {
            "type": "m.room.redaction", "event_id": "$r", "sender": "@alex:example.org",
            "origin_server_ts": 2, "redacts": "$x", "content": { "redacts": "$x" },
        } });
        assert!(!row_shown(&deleted, &rules, &shown));
        assert!(row_shown(&deleted, &rules, &all));
        // State: the name has a row, the room's creation and its power
        // levels only with hidden events shown.
        let name = event("m.room.name", Some(""), json!({ "name": "Room" }));
        assert!(row_shown(&name, &rules, &shown));
        let create = event("m.room.create", Some(""), json!({ "room_version": "11" }));
        assert!(!row_shown(&create, &rules, &shown));
        assert!(row_shown(&create, &rules, &all));
        let power = event("m.room.power_levels", Some(""), json!({ "users": {} }));
        assert!(!row_shown(&power, &rules, &shown));
        // Joining, unless memberships are hidden; a new name, unless those
        // are hidden; a membership event that changes nothing, never.
        let joined = event(
            "m.room.member",
            Some("@alex:example.org"),
            json!({ "membership": "join" }),
        );
        assert!(row_shown(&joined, &rules, &shown));
        let no_members = RowRule {
            hide_membership: true,
            ..RowRule::default()
        };
        assert!(!row_shown(&joined, &rules, &no_members));
        let mut renamed = event(
            "m.room.member",
            Some("@alex:example.org"),
            json!({ "membership": "join", "displayname": "Alex" }),
        );
        renamed["unsigned"] = json!({ "prev_content": { "membership": "join" } });
        assert!(row_shown(&renamed, &rules, &shown));
        assert!(!row_shown(
            &renamed,
            &rules,
            &RowRule {
                hide_profile: true,
                ..RowRule::default()
            }
        ));
        let mut same = joined.clone();
        same["unsigned"] = json!({ "prev_content": { "membership": "join" } });
        assert!(!row_shown(&same, &rules, &shown));
        // Folded into another event: never, whatever the settings say.
        let reaction = event(
            "m.reaction",
            None,
            json!({ "m.relates_to": { "rel_type": "m.annotation", "event_id": "$a", "key": "👍" } }),
        );
        assert!(!row_shown(&reaction, &rules, &all));
    }

    #[test]
    fn an_unknown_route_is_told_from_nothing_found() {
        assert!(route_unknown(400, Some("M_UNRECOGNIZED")));
        assert!(route_unknown(404, Some("M_UNRECOGNIZED")));
        assert!(route_unknown(404, None));
        assert!(route_unknown(405, Some("M_UNKNOWN")));
        assert!(!route_unknown(404, Some("M_NOT_FOUND")));
        assert!(!route_unknown(429, Some("M_LIMIT_EXCEEDED")));
        assert!(!route_unknown(403, Some("M_FORBIDDEN")));
    }
    #[test]
    fn a_cached_non_answer_is_not_a_complete_one() {
        let answered = (1_000, vec![json!({ "type": "m.room.topic" })], true);
        let left_out = (1_000, Vec::new(), false);
        assert_eq!(
            super::fresh_state(Some(&answered), 2_000, 60_000, true),
            Some(answered.1.clone())
        );
        assert_eq!(
            super::fresh_state(Some(&left_out), 2_000, 60_000, false),
            Some(Vec::new())
        );
        // Asked to be complete, the homeserver is asked again.
        assert_eq!(
            super::fresh_state(Some(&left_out), 2_000, 60_000, true),
            None
        );
        assert_eq!(
            super::fresh_state(Some(&answered), 70_000, 60_000, false),
            None
        );
        assert_eq!(super::fresh_state(None, 2_000, 60_000, false), None);
        // A stream's own list may lack what the stream never got: a complete
        // answer, which the syncs keep up to date, stays instead of it.
        let mut entry = answered.clone();
        super::remember(&mut entry, &[]);
        assert_eq!(
            super::fresh_state(Some(&entry), 2_000, 60_000, true),
            Some(answered.1.clone())
        );
        // It takes the place of one that is not, and makes it no complete one.
        let mut entry = left_out.clone();
        super::remember(&mut entry, &answered.1);
        assert_eq!(super::fresh_state(Some(&entry), 2_000, 60_000, true), None);
        assert_eq!(
            super::fresh_state(Some(&entry), 2_000, 60_000, false),
            Some(answered.1)
        );
    }

    fn state(id: &str, ts: u64, name: &str) -> Value {
        json!({
            "type": "in.cinny.room.power_level_tags",
            "state_key": "",
            "event_id": id,
            "origin_server_ts": ts,
            "content": { "100": { "name": name } },
        })
    }

    fn name(events: &[Value]) -> Value {
        events[0]["content"]["100"]["name"].clone()
    }

    #[test]
    fn an_echo_stands_until_the_homeservers_state_changes() {
        let mut echoes = Echoes::default();
        let before = vec![state("$old", 10, "Keeper")];
        // This device's clock runs behind: the echo still stands.
        echoes.add(state("$mine", 5, "Warden"), &before);
        assert_eq!(name(&echoes.over(before.clone())), "Warden");
        // The sync brings it.
        let mine = vec![state("$mine", 20, "Warden")];
        assert_eq!(name(&echoes.over(mine.clone())), "Warden");
        // A redaction keeps the event's ID and time; the echo is gone.
        let mut redacted = mine;
        redact_state(&mut redacted, &json!({ "redacts": "$mine" }));
        assert_eq!(echoes.over(redacted)[0]["content"], json!({}));
    }

    #[test]
    fn someone_elses_change_replaces_an_echo_from_a_clock_ahead() {
        let mut echoes = Echoes::default();
        let before = vec![state("$old", 10, "Keeper")];
        echoes.add(state("$mine", 9_999, "Warden"), &before);
        let theirs = vec![state("$theirs", 30, "Steward")];
        assert_eq!(name(&echoes.over(theirs)), "Steward");
    }

    #[test]
    fn an_echo_the_store_already_has_is_not_kept() {
        let mut echoes = Echoes::default();
        let stored = vec![state("$mine", 20, "Warden")];
        echoes.add(state("$mine", 99, "Warden"), &stored);
        let mut redacted = stored;
        redact_state(&mut redacted, &json!({ "content": { "redacts": "$mine" } }));
        assert_eq!(echoes.over(redacted)[0]["content"], json!({}));
    }
}

/// Waits until a room's stored members change for `user` or the account: a
/// whole member list taken in, or members updated that name either. Waits
/// for ever when no room is left to hear from.
async fn members_touched(
    receivers: &mut Vec<tokio::sync::broadcast::Receiver<matrix_sdk_base::RoomMembersUpdate>>,
    user: &UserId,
    own: Option<&UserId>,
) -> bool {
    loop {
        if receivers.is_empty() {
            return std::future::pending().await;
        }
        let (received, index, rest) =
            futures_util::future::select_all(receivers.iter_mut().map(|r| Box::pin(r.recv())))
                .await;
        drop(rest);
        match received {
            Ok(matrix_sdk_base::RoomMembersUpdate::FullReload) | Err(RecvError::Lagged(_)) => {
                return true;
            }
            Ok(matrix_sdk_base::RoomMembersUpdate::Partial { user_ids, .. }) => {
                if user_ids.contains(user) || own.is_some_and(|own| user_ids.contains(own)) {
                    return true;
                }
            }
            // The room is gone: the account's leave is told by the sync.
            Err(RecvError::Closed) => {
                receivers.swap_remove(index);
            }
        }
    }
}

/// Whether a sync's room updates touch where the account meets `user`: a
/// membership of the user's or of the account's in a joined room, or a room
/// the account left.
fn touches_membership(
    update: &matrix_sdk::sync::RoomUpdates,
    user: &UserId,
    own: Option<&UserId>,
) -> bool {
    if !update.left.is_empty() {
        return true;
    }
    let names = |raw: &Raw<AnySyncTimelineEvent>| {
        raw.get_field::<String>("type").ok().flatten().as_deref() == Some("m.room.member")
            && raw
                .get_field::<String>("state_key")
                .ok()
                .flatten()
                .is_some_and(|key| {
                    key == user.as_str() || own.is_some_and(|own| key == own.as_str())
                })
    };
    update.joined.values().any(|joined| {
        let state = match &joined.state {
            matrix_sdk::sync::State::Before(events) | matrix_sdk::sync::State::After(events) => {
                events
            }
        };
        state.iter().any(|raw| names(raw.cast_ref_unchecked()))
            || joined
                .timeline
                .events
                .iter()
                .any(|event| names(event.raw()))
    })
}

/// Where the account and a user meet by what the device knows.
struct KnownRooms {
    met: UserRooms,
    /// The joined rooms where the user is known and not in them, with the
    /// member event that says so.
    out: HashMap<String, Option<OwnedEventId>>,
}

/// What a homeserver's lookup of the rooms shared with a user said.
enum MutualRooms {
    /// It offers no lookup.
    NotOffered,
    Answered(Vec<String>),
    /// It offers one, which did not answer.
    Failed(BackendError),
}

/// One version of the shared rooms lookup: its path and the names of its
/// pagination fields.
#[derive(Clone, Copy)]
struct MutualRoute {
    path: &'static str,
    /// The query parameter that asks for the next page.
    from: &'static str,
    /// The answer's field that names the next page.
    next: &'static str,
}

impl MutualRoute {
    const STABLE: MutualRoute = MutualRoute {
        path: "/_matrix/client/v1/mutual_rooms",
        from: "from",
        next: "next_batch",
    };
    const UNSTABLE: MutualRoute = MutualRoute {
        path: "/_matrix/client/unstable/uk.half-shot.msc2666/user/mutual_rooms",
        from: "batch_token",
        next: "next_batch_token",
    };
}

/// Keeps what the homeserver said of a room's state of one type. Nothing
/// else is let go meanwhile: what is known is shown whatever its age, also
/// offline (`known_state`), and the cache holds only the few types the sync
/// leaves out, of the rooms opened in this run.
fn insert_state(
    cache: &mut super::StateCache,
    key: (OwnedRoomId, String),
    now: u64,
    events: Vec<Value>,
    answered: bool,
) {
    cache.insert(key, (now, events, answered));
}

#[cfg(test)]
mod state_cache_tests {
    use super::*;

    fn key(n: usize) -> (OwnedRoomId, String) {
        (
            OwnedRoomId::try_from(format!("!room{n}:example.org").as_str()).unwrap(),
            "m.room.tombstone".to_owned(),
        )
    }

    /// What was learned of a room's state stays, however old and however
    /// many other rooms were asked about since: it is what the room shows
    /// until the homeserver answers again, and all it shows offline.
    #[test]
    fn known_state_stays_whatever_its_age() {
        let mut cache = super::super::StateCache::new();
        let t0 = 1_000_000u64;
        let event = serde_json::json!({ "type": "m.room.tombstone" });
        insert_state(&mut cache, key(0), t0, vec![event.clone()], true);
        let much_later = t0 + STATE_CACHE_MS * 1000;
        for i in 1..=1000 {
            insert_state(&mut cache, key(i), much_later + i as u64, Vec::new(), true);
        }
        assert_eq!(cache.get(&key(0)), Some(&(t0, vec![event], true)));
        assert_eq!(cache.len(), 1001);
    }
}

#[cfg(all(test, not(target_family = "wasm")))]
mod member_list_tests {
    use super::*;
    use dirac_protocol::Down;
    use matrix_sdk::ruma::api::client::sync::sync_events::msc4186 as http;
    use serde_json::json;
    use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};

    const HALL: &str = "!hall:example.org";
    const ANN: &str = "@ann:example.org";

    #[test]
    fn a_list_that_lacks_members_comes_sooner_and_a_costly_one_later() {
        let at = Instant::now();
        let fetched = |ran: u64, failed: bool, skipped: bool, why: MembersFor| {
            MembersFetched {
                at,
                ran: Duration::from_secs(ran),
                failed,
                refused: false,
                skipped,
            }
            .next(why)
            .saturating_duration_since(at)
        };
        let after = |ran, failed, why| fetched(ran, failed, false, why);
        assert_eq!(after(1, false, MembersFor::Lacking), MEMBERS_LACKING);
        assert_eq!(
            after(10, false, MembersFor::Lacking),
            Duration::from_secs(600)
        );
        assert_eq!(after(90, false, MembersFor::Lacking), MEMBERS_BY_ITSELF);
        assert_eq!(after(1, false, MembersFor::ItsOwn), MEMBERS_BY_ITSELF);
        assert_eq!(after(1, true, MembersFor::ItsOwn), MEMBERS_FAILED);
        assert_eq!(
            after(180, true, MembersFor::Lacking),
            Duration::from_secs(180)
        );
        // A call asks at once for what a sync skipped, then not so soon again.
        let call = MembersFor::Call;
        assert_eq!(after(90, false, call), Duration::ZERO);
        assert_eq!(fetched(1, false, true, call), MEMBERS_SKIPPED);
        assert_eq!(fetched(90, false, true, call), Duration::from_secs(90));
        assert_eq!(after(1, true, call), MEMBERS_FAILED);
        assert_eq!(after(1, true, MembersFor::Caller), MEMBERS_KEY_FAILED);
        assert_eq!(after(1, false, MembersFor::Caller), MEMBERS_LACKING);

        // Failed as the computer woke, having run all the while by its clock.
        let asleep = Duration::from_secs(10 * 60);
        let slept = MembersFetched::since(Instant::now() - asleep, true);
        assert_eq!(slept.next(MembersFor::Lacking) - slept.at, MEMBERS_LACKING);
    }

    fn member_event(user: &str, name: &str, membership: &str, ts: u64) -> Value {
        json!({
            "type": "m.room.member", "event_id": format!("${user}{ts}"), "room_id": HALL,
            "sender": user, "state_key": user, "origin_server_ts": ts,
            "content": { "membership": membership, "displayname": name },
        })
    }

    async fn sync(active: &Active, timeline: Vec<Value>, limited: bool, joined: u32) {
        let mut room = http::response::Room::new();
        room.timeline = timeline
            .iter()
            .map(|event| Raw::new(event).unwrap().cast_unchecked())
            .collect();
        room.limited = limited;
        room.joined_count = Some(joined.into());
        let mut response = http::Response::new("1".to_owned());
        response.rooms.insert(RoomId::parse(HALL).unwrap(), room);
        active
            .client
            .process_sliding_sync_test_helper(&response, &Default::default())
            .await
            .unwrap();
    }

    /// The emoji packs of a room, asked for again and again as it is opened:
    /// one request, for as long as the sync tells what changes of them. A
    /// change it brings is taken in, a deletion too, and once it left
    /// something out they are asked for again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_packs_of_a_room_are_asked_for_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        const PACK: &str = "im.ponies.room_emotes";
        let pack = |key: &str, id: &str, name: &str| {
            json!({
                "type": PACK, "event_id": id, "room_id": HALL, "sender": ANN,
                "state_key": key, "origin_server_ts": 1,
                "content": { "pack": { "display_name": name } },
            })
        };
        let requests = Arc::new(AtomicUsize::new(0));
        let counted = requests.clone();
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            if received.method == "POST" && received.path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if received.body["conn_id"] == STATE_CONNECTION
                || received.body["conn_id"] == STATES_CONNECTION
            {
                counted.fetch_add(1, Ordering::SeqCst);
                Some((
                    200,
                    json!({ "pos": "1", "rooms": {
                        HALL: { "required_state": [pack("cats", "$cats", "Cats")] },
                    } }),
                ))
            } else {
                None
            }
        })
        .await;
        let room = active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        let asked = || requests.load(Ordering::SeqCst);
        let names = async || -> Vec<String> {
            let events = active.fetch_state(&room, PACK).await;
            let mut names: Vec<String> = events
                .iter()
                .filter_map(|event| event["content"]["pack"]["display_name"].as_str())
                .map(str::to_owned)
                .collect();
            names.sort();
            names
        };
        let until = async |wanted: &[&str]| {
            for _ in 0..200 {
                if names().await == wanted {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            panic!("{:?} are not {wanted:?}", names().await);
        };
        let before = asked();
        until(&["Cats"]).await;
        let first = asked();
        assert_eq!(first, before + 1);

        sync(&active, vec![pack("dogs", "$dogs", "Dogs")], false, 1).await;
        until(&["Cats", "Dogs"]).await;
        sync(&active, vec![pack("cats", "$cats2", "Big cats")], false, 1).await;
        until(&["Big cats", "Dogs"]).await;
        // Hours later, still nothing left out.
        for entry in active.state_cache.lock().unwrap().values_mut() {
            entry.0 -= 6 * 60 * 60 * 1000;
        }
        assert_eq!(names().await, ["Big cats", "Dogs"]);
        assert_eq!(asked(), first, "the packs were asked for again");

        sync(&active, Vec::new(), true, 1).await;
        until(&["Cats"]).await;
        assert_eq!(asked(), first + 1);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// What a gap hid of the packs of a room on screen is asked for, also when
    /// they were asked for just before the gap: once, however many gaps come.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn packs_changed_in_a_gap_soon_after_opening_are_shown() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        const PACK: &str = "im.ponies.room_emotes";
        let requests = Arc::new(AtomicUsize::new(0));
        let counted = requests.clone();
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            if received.method == "POST" && received.path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if received.body["conn_id"] == STATE_CONNECTION {
                let name = match counted.fetch_add(1, Ordering::SeqCst) {
                    0 => "Cats",
                    _ => "Dogs",
                };
                let pack = json!({
                    "type": PACK, "event_id": format!("${name}"), "room_id": HALL, "sender": ANN,
                    "state_key": "", "origin_server_ts": 1,
                    "content": { "pack": { "display_name": name } },
                });
                Some((
                    200,
                    json!({ "pos": "1", "rooms": { HALL: { "required_state": [pack] } } }),
                ))
            } else {
                None
            }
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        let (sender, mut messages) = unbounded_channel();
        let connection = crate::conn::Connection::new(Arc::new(move |message| {
            let _ = sender.send(message);
        }));
        let streaming = active.clone();
        let stream = tokio::spawn(async move {
            let params = RoomStateParams {
                room_id: HALL.to_owned(),
                event_type: PACK.to_owned(),
            };
            let emitter = Emitter::new(connection, 1);
            streaming.room_state_stream(params, &emitter).await
        });
        let mut shows = async |name: &str| {
            let named = async {
                while let Some(message) = messages.recv().await {
                    let rows = match message {
                        Down::Snap { data, .. } => data.as_array().cloned().unwrap_or_default(),
                        Down::Diff { ops, .. } => ops,
                        _ => continue,
                    };
                    let shown = |row: &Value| {
                        row.get("value").unwrap_or(row)["content"]["pack"]["display_name"] == name
                    };
                    if rows.iter().any(shown) {
                        return;
                    }
                }
                panic!("the stream ended");
            };
            matrix_sdk::timeout::timeout(named, Duration::from_secs(5))
                .await
                .unwrap_or_else(|_| panic!("{name} never came"));
        };
        shows("Cats").await;
        for _ in 0..3 {
            sync(&active, Vec::new(), true, 1).await;
        }
        shows("Dogs").await;
        tokio::time::sleep(Duration::from_millis(STATE_REFETCH_AFTER_MS + 200)).await;
        assert_eq!(requests.load(Ordering::SeqCst), 2);

        stream.abort();
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The room's member list, opened, and what it says.
    fn open_list(
        active: &Arc<Active>,
    ) -> (tokio::task::JoinHandle<Result<()>>, UnboundedReceiver<Down>) {
        let (sender, messages) = unbounded_channel();
        let connection = crate::conn::Connection::new(Arc::new(move |message| {
            let _ = sender.send(message);
        }));
        let active = active.clone();
        let stream = tokio::spawn(async move {
            let emitter = Emitter::new(connection, 1);
            let params = RoomParams {
                room_id: HALL.to_owned(),
            };
            active.members_stream(params, &emitter).await
        });
        (stream, messages)
    }

    /// Waits until the stream says of `user` what `check` wants.
    async fn told(
        messages: &mut UnboundedReceiver<Down>,
        user: &str,
        check: impl Fn(&Value) -> bool,
    ) {
        matrix_sdk::timeout::timeout(
            async {
                while let Some(message) = messages.recv().await {
                    let rows = match message {
                        Down::Snap { data, .. } => data.as_array().cloned().unwrap_or_default(),
                        Down::Diff { ops, .. } => ops,
                        _ => continue,
                    };
                    if rows.iter().any(|row| {
                        let row = row.get("value").unwrap_or(row);
                        row["userId"] == user && check(row)
                    }) {
                        return;
                    }
                }
                panic!("the stream ended");
            },
            Duration::from_secs(5),
        )
        .await
        .unwrap_or_else(|_| panic!("nothing told of {user}"));
    }

    /// Someone who joins where the homeserver tells it in the timeline alone
    /// (as Continuwuity does) is in the open member list at once, though the
    /// whole list is not fetched again; the list does not count as loading
    /// meanwhile, and stays incomplete for what shares keys by it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_join_only_the_timeline_tells_is_shown_without_another_list() {
        const ME: &str = "@me:example.org";
        const BOB: &str = "@bob:example.org";
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(|received| {
            if received.method == "POST" && received.path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if received.path.ends_with("/members") {
                Some((
                    200,
                    json!({ "chunk": [
                        member_event(ME, "Me", "join", 1),
                        member_event(ANN, "Ann", "join", 2),
                    ] }),
                ))
            } else {
                None
            }
        })
        .await;
        let room = active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        let lists = || {
            log.lock()
                .unwrap()
                .iter()
                .filter(|line| line.contains("/members"))
                .count()
        };
        let (stream, mut messages) = open_list(&active);
        told(&mut messages, ANN, |row| row["membership"] == "joined").await;
        let fetched = lists();
        assert!(active.member_fetches.loaded(&room));

        sync(&active, vec![member_event(BOB, "Ann", "join", 3)], false, 3).await;
        told(&mut messages, BOB, |row| {
            row["membership"] == "joined" && row["nameAmbiguous"] == true
        })
        .await;
        assert!(!room.are_members_synced(), "keys must not go by this list");
        assert!(active.member_fetches.loaded(&room), "the list loads anew");

        sync(
            &active,
            vec![member_event(BOB, "Ann", "leave", 4)],
            false,
            2,
        )
        .await;
        told(&mut messages, BOB, |row| row["membership"] == "left").await;
        stream.abort();

        // One who joins while the list is closed is in it when it opens.
        const CAT: &str = "@cat:example.org";
        sync(&active, vec![member_event(CAT, "Cat", "join", 5)], false, 3).await;
        let (stream, mut messages) = open_list(&active);
        told(&mut messages, CAT, |row| row["membership"] == "joined").await;
        assert_eq!(lists(), fetched, "the whole list was fetched again");

        stream.abort();
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Who came while the account was out of a room is in its list once the
    /// account is back, here or by another device, however short ago the list
    /// was fetched.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_room_joined_again_has_its_list_fetched_again() {
        use crate::account::members_told::tests::sync_now;
        const ME: &str = "@me:example.org";
        let here = Arc::new(Mutex::new(vec![member_event(ME, "Me", "join", 1)]));
        let list = here.clone();
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            if received.method == "POST" && received.path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if received.method == "POST" && received.path.ends_with("/leave") {
                Some((200, json!({})))
            } else if received.path.ends_with("/members") {
                Some((200, json!({ "chunk": *list.lock().unwrap() })))
            } else {
                None
            }
        })
        .await;
        let join = async || {
            let params = JoinParams {
                id_or_alias: HALL.to_owned(),
                via: Vec::new(),
            };
            active.join(params).await.expect("joined");
        };
        let hall = RoomId::parse(HALL).unwrap();
        join().await;
        let room = active.client.get_room(&hall).unwrap();
        assert!(active.fetch_members(&room, MembersFor::Lacking).await);
        let listed = async |user: &str| {
            let (stream, mut messages) = open_list(&active);
            told(&mut messages, user, |row| row["membership"] == "joined").await;
            stream.abort();
        };

        // Here.
        let leave = RoomParams {
            room_id: HALL.to_owned(),
        };
        active.leave(leave).await.expect("left");
        assert_eq!(room.state(), RoomState::Left);
        here.lock()
            .unwrap()
            .push(member_event(ANN, "Ann", "join", 2));
        join().await;
        listed(ANN).await;

        // Taken out by someone, and back by another device.
        const BOB: &str = "@bob:example.org";
        sync_now(&active, &[], &[member_event(ME, "Me", "leave", 3)]).await;
        assert_eq!(room.state(), RoomState::Left);
        here.lock()
            .unwrap()
            .push(member_event(BOB, "Bob", "join", 4));
        tokio::time::sleep(Duration::from_millis(50)).await;
        sync_now(&active, &[], &[member_event(ME, "Me", "join", 5)]).await;
        assert_eq!(room.state(), RoomState::Joined);
        listed(BOB).await;

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Reading the members of a large room takes long: an open list reads them
    /// again for what changes one, not for every message of the room.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn messages_do_not_have_an_open_list_read_again() {
        use crate::account::members_told::tests::sync as sync_state;
        const ME: &str = "@me:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|received| {
            if received.method == "POST" && received.path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if received.path.ends_with("/members") {
                Some((
                    200,
                    json!({ "chunk": [
                        member_event(ME, "Me", "join", 1),
                        member_event(ANN, "Ann", "join", 2),
                    ] }),
                ))
            } else {
                None
            }
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        let read = &active.members_told.read;
        let reads = || read.load(std::sync::atomic::Ordering::SeqCst);
        let (stream, mut messages) = open_list(&active);
        told(&mut messages, ANN, |_| true).await;
        sync_state(&active, &[], &[member_event(ANN, "Anna", "join", 3)], false).await;
        told(&mut messages, ANN, |row| row["displayName"] == "Anna").await;

        let before = reads();
        assert!(before > 0, "nothing is counted");
        for n in 0..30 {
            let said = json!({
                "type": "m.room.message", "event_id": format!("$said{n}"), "sender": ANN,
                "origin_server_ts": 10 + n, "content": { "msgtype": "m.text", "body": "x" },
            });
            sync(&active, vec![said], false, 2).await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        sync_state(
            &active,
            &[],
            &[member_event(ANN, "Annie", "join", 50)],
            false,
        )
        .await;
        told(&mut messages, ANN, |row| row["displayName"] == "Annie").await;
        let read = reads() - before;
        assert!(read <= 3, "read {read} times");

        // Everything else that changes a row still does: here the deletion of
        // an invitation that gave someone a name.
        const CAT: &str = "@cat:example.org";
        let mut invited = member_event(CAT, "Cat", "invite", 51);
        invited["sender"] = ANN.into();
        sync_state(&active, &[], &[invited], false).await;
        told(&mut messages, CAT, |row| row["displayName"] == "Cat").await;
        let deleted = json!({
            "type": "m.room.redaction", "event_id": "$deleted", "sender": ANN,
            "origin_server_ts": 52, "redacts": format!("${CAT}51"),
            "content": { "redacts": format!("${CAT}51") },
        });
        sync(&active, vec![deleted], false, 2).await;
        told(&mut messages, CAT, |row| row["displayName"].is_null()).await;
        let levels = json!({
            "type": "m.room.power_levels", "event_id": "$levels", "sender": ME, "state_key": "",
            "origin_server_ts": 52, "content": { "users": { ANN: 50 } },
        });
        let created = json!({
            "type": "m.room.create", "event_id": "$created", "sender": ME, "state_key": "",
            "origin_server_ts": 1, "content": { "room_version": "11" },
        });
        sync_state(&active, &[], &[created, levels], false).await;
        told(&mut messages, ANN, |row| row["powerLevel"] == 50).await;
        let mut ignores = http::Response::new("2".to_owned());
        ignores.extensions.account_data.global = vec![
            Raw::new(&json!({
                "type": "m.ignored_user_list", "content": { "ignored_users": { ANN: {} } },
            }))
            .unwrap()
            .cast_unchecked(),
        ];
        active
            .client
            .process_sliding_sync_test_helper(&ignores, &Default::default())
            .await
            .unwrap();
        told(&mut messages, ANN, |row| row["ignored"] == true).await;

        stream.abort();
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A room that only lacks one member event asks for that one, once; the
    /// whole list only from a homeserver that does not give it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn one_member_lacking_is_read_alone() {
        const ME: &str = "@me:example.org";
        for gives in [true, false] {
            let (account, active, dir, log) =
                crate::account::auth::tests::signed_in(move |received| {
                    if received.method == "POST" && received.path.contains("/join") {
                        Some((200, json!({ "room_id": HALL })))
                    } else if received.path.contains("/state/m.room.member/") {
                        // The account looks for its own by itself.
                        if !received.path.contains("ann") {
                            Some((200, member_event(ME, "Me", "join", 1)))
                        } else {
                            gives.then(|| (200, member_event(ANN, "Ann", "join", 1)))
                        }
                    } else if received.path.ends_with("/members") {
                        Some((
                            200,
                            json!({ "chunk": [
                                member_event(ME, "Me", "join", 1),
                                member_event(ANN, "Ann", "join", 1),
                            ] }),
                        ))
                    } else {
                        None
                    }
                })
                .await;
            let room = active
                .client
                .join_room_by_id(&RoomId::parse(HALL).unwrap())
                .await
                .expect("joined");
            let ann = UserId::parse(ANN).unwrap();
            for _ in 0..3 {
                active.load_member(&room, &ann, MembersFor::ItsOwn).await;
            }
            let asked = |what: &str| {
                let log = log.lock().unwrap();
                log.iter().filter(|line| line.contains(what)).count()
            };
            assert!(crate::account::reconcile::joined_known(&room, &ann).await);
            let asked_for_ann = log
                .lock()
                .unwrap()
                .iter()
                .filter(|line| line.contains("/state/m.room.member/") && line.contains("ann"))
                .count();
            assert_eq!(asked_for_ann, 1);
            assert_eq!(asked("/members"), usize::from(!gives));
            account.shutdown().await;
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// Where a homeserver does not give the member event of someone who came to
    /// a call, the list is fetched for them however short ago the last one was,
    /// but not for each at once, and not again and again for one it lacks too.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_caller_whose_event_is_withheld_is_in_the_list() {
        const ME: &str = "@me:example.org";
        let here = Arc::new(Mutex::new(vec![member_event(ME, "Me", "join", 1)]));
        let list = here.clone();
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(move |received| {
            if received.method == "POST" && received.path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if received.path.ends_with("/members") {
                Some((200, json!({ "chunk": *list.lock().unwrap() })))
            } else {
                None
            }
        })
        .await;
        let hall = RoomId::parse(HALL).unwrap();
        let room = active.client.join_room_by_id(&hall).await.expect("joined");
        assert!(active.fetch_members(&room, MembersFor::Lacking).await);
        let lists = || {
            let log = log.lock().unwrap();
            log.iter().filter(|line| line.contains("/members")).count()
        };
        assert_eq!(lists(), 1);
        let seek = async |user: &str| {
            let user = UserId::parse(user).unwrap();
            active.load_member(&room, &user, MembersFor::Caller).await;
            crate::account::reconcile::joined_known(&room, &user).await
        };
        let ago = |seconds: u64| {
            Some(MembersFetched {
                at: Instant::now() - Duration::from_secs(seconds),
                ran: Duration::ZERO,
                failed: false,
                refused: false,
                skipped: true,
            })
        };
        let last = |user: Option<&str>| {
            let user = user.map(|user| UserId::parse(user).unwrap());
            active.member_fetches.last(&room, user.as_deref())
        };

        here.lock()
            .unwrap()
            .push(member_event(ANN, "Ann", "join", 1));
        assert!(seek(ANN).await);
        assert_eq!(lists(), 2);

        // Another right after waits for the next list, and is not forgotten.
        const BOB: &str = "@bob:example.org";
        here.lock()
            .unwrap()
            .push(member_event(BOB, "Bob", "join", 1));
        assert!(!seek(BOB).await);
        assert_eq!(lists(), 2);
        *last(None).lock().await = ago(61);
        let next = last(Some(BOB)).lock().await.unwrap();
        assert_eq!(next.next(MembersFor::Caller) - next.at, MEMBERS_KEY_FAILED);
        *last(Some(BOB)).lock().await = Some(MembersFetched {
            at: Instant::now() - MEMBERS_KEY_FAILED,
            ..next
        });
        assert!(seek(BOB).await);
        assert_eq!(lists(), 3);

        // One who is not in the room at all.
        const GONE: &str = "@gone:example.org";
        *last(None).lock().await = ago(61);
        assert!(!seek(GONE).await);
        assert_eq!(lists(), 4);
        *last(None).lock().await = ago(61);
        *last(Some(GONE)).lock().await = ago(301);
        assert!(!seek(GONE).await);
        assert_eq!(lists(), 4);

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The rooms shared with someone: what the homeserver said once does not
    /// hold where the device sees them leave since, and one that does not
    /// answer is not asked again for what others do, before its pause is over.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn rooms_shared_follow_what_the_device_sees() {
        const BOB: &str = "@bob:example.org";
        // Whether the homeserver answers, whether they are seen to join, and
        // whether an earlier leave of theirs is known.
        for (answers, joins, left) in [
            (true, true, false),
            (true, false, false),
            (true, false, true),
            (false, true, false),
        ] {
            let (account, active, dir, log) = crate::account::auth::tests::signed_in_asking(
                |received| {
                    (received.path == "/_matrix/client/versions").then(|| {
                        (
                            200,
                            json!({
                                "versions": ["v1.11"],
                                "unstable_features": {
                                    "org.matrix.simplified_msc3575": true,
                                    "uk.half-shot.msc2666.query_mutual_rooms.stable": true,
                                },
                            }),
                        )
                    })
                },
                move |received| {
                    if received.method == "POST" && received.path.contains("/join") {
                        Some((200, json!({ "room_id": HALL })))
                    } else if received.path.contains("/mutual_rooms") && answers {
                        Some((200, json!({ "joined": [HALL] })))
                    } else {
                        None
                    }
                },
            )
            .await;
            active
                .client
                .join_room_by_id(&RoomId::parse(HALL).unwrap())
                .await
                .expect("joined");
            if left {
                let mut told = active.members_told.subscribe();
                sync(
                    &active,
                    vec![member_event(ANN, "Ann", "leave", 0)],
                    false,
                    2,
                )
                .await;
                matrix_sdk::timeout::timeout(told.recv(), Duration::from_secs(5))
                    .await
                    .expect("in time")
                    .expect("told");
            }
            let lookups = || {
                let log = log.lock().unwrap();
                log.iter()
                    .filter(|line| line.contains("/mutual_rooms"))
                    .count()
            };
            let (sender, mut messages) = unbounded_channel();
            let connection = crate::conn::Connection::new(Arc::new(move |message| {
                let _ = sender.send(message);
            }));
            let stream = tokio::spawn({
                let active = active.clone();
                async move {
                    let emitter = Emitter::new(connection, 1);
                    let params = UserParams {
                        user_id: ANN.to_owned(),
                    };
                    active.user_rooms_stream(params, &emitter).await
                }
            });
            let mut shared = async |rooms: &[&str]| {
                matrix_sdk::timeout::timeout(
                    async {
                        while let Some(message) = messages.recv().await {
                            if let Down::Snap { data, .. } = message
                                && data["shared"] == json!(rooms)
                            {
                                return;
                            }
                        }
                        panic!("the stream ended");
                    },
                    Duration::from_secs(5),
                )
                .await
                .unwrap_or_else(|_| panic!("not {rooms:?}"));
            };
            shared(if answers { &[HALL] } else { &[] }).await;
            let asked = lookups();
            assert!(asked > 0);
            for n in 1..5 {
                let bob = member_event(BOB, &format!("Bob {n}"), "join", n);
                sync(&active, vec![bob], false, 3).await;
            }
            if joins {
                sync(&active, vec![member_event(ANN, "Ann", "join", 5)], false, 3).await;
            }
            if !answers {
                shared(&[HALL]).await;
            }
            sync(
                &active,
                vec![member_event(ANN, "Ann", "leave", 6)],
                false,
                2,
            )
            .await;
            shared(&[]).await;
            assert_eq!(lookups(), asked, "asked again, {answers} {joins} {left}");

            stream.abort();
            account.shutdown().await;
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// An open list that the homeserver refuses is not asked for again by
    /// itself, until the account joined the room anew.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_refused_list_comes_after_a_new_join() {
        use std::sync::atomic::{AtomicBool, Ordering};

        const BOB: &str = "@bob:example.org";
        let gives = Arc::new(AtomicBool::new(false));
        let given = gives.clone();
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(move |received| {
            if received.method == "POST" && received.path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if !received.path.ends_with("/members") {
                None
            } else if given.load(Ordering::SeqCst) {
                let bob = member_event(BOB, "Bob", "join", 2);
                Some((200, json!({ "chunk": [bob] })))
            } else {
                let refusal = json!({ "errcode": "M_FORBIDDEN", "error": "not for you" });
                Some((403, refusal))
            }
        })
        .await;
        let room = active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        let asked = || {
            let log = log.lock().unwrap();
            log.iter().filter(|line| line.contains("/members")).count()
        };
        let (stream, mut messages) = open_list(&active);
        let last = active.member_fetches.last(&room, None);
        while !last.lock().await.is_some_and(|last| last.failed) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let before = asked();
        last.lock().await.as_mut().unwrap().at = Instant::now() - MEMBERS_FAILED * 2;
        for _ in 0..3 {
            sync(&active, Vec::new(), true, 2).await;
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        assert_eq!(asked(), before);

        gives.store(true, Ordering::SeqCst);
        room.update_room_info(|info| {
            (
                info,
                matrix_sdk_base::RoomInfoNotableUpdateReasons::MEMBERSHIP,
            )
        })
        .await;
        told(&mut messages, BOB, |row| row["membership"] == "joined").await;

        stream.abort();
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A list a sync with a gap left behind is fetched again by itself once
    /// it is due, with nothing more happening in the room.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_list_behind_a_gap_comes_again_by_itself() {
        const ME: &str = "@me:example.org";
        const BOB: &str = "@bob:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in({
            let asked = std::sync::atomic::AtomicUsize::new(0);
            move |received| {
                if received.method == "POST" && received.path.contains("/join") {
                    Some((200, json!({ "room_id": HALL })))
                } else if received.path.ends_with("/members") {
                    let mut chunk = vec![member_event(ME, "Me", "join", 1)];
                    if asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst) > 0 {
                        chunk.push(member_event(BOB, "Bob", "join", 2));
                    }
                    Some((200, json!({ "chunk": chunk })))
                } else {
                    None
                }
            }
        })
        .await;
        let room = active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        assert!(active.fetch_members(&room, MembersFor::Lacking).await);
        // Fetched almost `MEMBERS_LACKING` ago.
        let last =
            active.member_fetches.last.lock().unwrap()[&(room.room_id().to_owned(), None)].clone();
        let long_ago = Instant::now() - MEMBERS_LACKING + Duration::from_secs(1);
        last.lock().await.as_mut().unwrap().at = long_ago;

        let (stream, mut messages) = open_list(&active);
        told(&mut messages, ME, |_| true).await;
        sync(&active, Vec::new(), true, 2).await;
        told(&mut messages, BOB, |row| row["membership"] == "joined").await;

        stream.abort();
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }
}
